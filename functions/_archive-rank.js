const MAX_ARCHIVES = 20;
const MAX_CELL_SCAN = 512;
const encoder = new TextEncoder();

function countFor(counts, keys) {
  let sum = 0;
  for (const key of keys) {
    const count = Object.hasOwn(counts, key) ? counts[key] : 0;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid rank count");
    sum += count;
  }
  if (!Number.isSafeInteger(sum)) throw new Error("Invalid rank sum");
  return sum;
}

function archiveCountKeys(archives) {
  return archives.map(key => "a" + Array.from(encoder.encode(key),
    byte => byte.toString(16).padStart(2, "0").toUpperCase()).join(""));
}

function orderedEntries(json, countIndex, keys) {
  const rows = Object.entries(JSON.parse(json)).map(([key, values]) => {
    const [date, id] = values;
    if (typeof date !== "string" || !Number.isSafeInteger(id)) throw new Error("Invalid sort boundary");
    return { key, boundary: [date, id], count: countFor(values[countIndex], keys) };
  });
  // SQLite uses BINARY order on canonical ASCII timestamps.
  return rows.sort((a, b) => a.boundary[0] < b.boundary[0] ? -1
    : a.boundary[0] > b.boundary[0] ? 1 : a.boundary[1] - b.boundary[1]);
}

function locate(rows, rank) {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (rank < row.count) return { row, index, offset: rank };
    rank -= row.count;
  }
  throw new Error("Rank outside directory");
}

// Boundary strings stay unchanged on the wire. Bind the integer key only for the seek.
export function orderSeconds(stamp) {
  if (typeof stamp !== "string") throw new Error("Invalid sort boundary");
  if (/^U[0-9]{12}$/u.test(stamp)) {
    const value = Number(stamp.slice(1));
    if (value >= 1797573600 && value <= 253402300799) return value;
  }
  stamp = stamp.replace(/\.000Z$/u, "Z");
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/u.test(stamp)) {
    const ms = Date.parse(stamp);
    if (Number.isFinite(ms) && new Date(ms).toISOString().replace(".000Z", "Z") === stamp) return ms / 1000;
  }
  throw new Error("Invalid sort boundary");
}

// A single exclusive anchor suffices. The index stops at LIMIT even when
// the page crosses many cells. Separate seeks avoid scanning timestamp ties.
function rankedWindow(db, archives, columns, upper, limit) {
  const bindings = [upper ? orderSeconds(upper[0]) : null, upper?.[1] ?? null, limit, ...archives];
  const ctes = archives.map((_, index) => {
    const archive = `?${index + 4}`;
    const ranges = upper ? ["order_s = ?1 AND order_id < ?2", "order_s < ?1"] : ["1"];
    const queries = ranges.map(range => `SELECT ${columns} FROM posts INDEXED BY idx_posts_order_created_at
      WHERE archive_key = ${archive} AND status = 'active' AND ${range}
        AND archive_slot = (SELECT archive_slot FROM archives WHERE archive_key = ${archive} AND is_public = 1)`);
    return `archive_${index} AS (${queries.join(" UNION ALL ")})`;
  });
  const windows = [];
  for (let start = 0; start < archives.length; start += 5) {
    const window = archives.slice(start, start + 5).map((_, index) => `SELECT * FROM archive_${start + index}`);
    ctes.push(`window_${start} AS (${window.join(" UNION ALL ")})`);
    windows.push(`SELECT * FROM window_${start}`);
  }
  return db.prepare(`WITH ${ctes.join(", ")}
    ${windows.join(" UNION ALL ")}
    ORDER BY order_s DESC, order_id DESC LIMIT ?3`).bind(...bindings);
}

export const rankStateSql = "SELECT mode, revision, groups_json FROM archive_rank_state WHERE id = 1";
const publicSql = "SELECT archive_key FROM archives WHERE is_public = 1 ORDER BY archive_key";
const groupSql = "SELECT cells_json FROM archive_rank_groups WHERE group_key = ?";

function pagePosition(state, keys, page, size) {
  const groups = orderedEntries(state.groups_json, 2, keys);
  const total = groups.reduce((sum, group) => sum + group.count, 0);
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error("Invalid rank total");
  const current = Math.min(page, Math.ceil(total / size));
  const offset = (current - 1) * size;
  return { groups, total, page: current, offset, count: Math.min(size, total - offset), group: locate(groups, offset) };
}

function anchorFor(position, row, keys) {
  const { group, groups } = position;
  const cells = orderedEntries(row.cells_json, 3, keys);
  if (!cells.length || cells[0].boundary[0] !== group.row.boundary[0]
      || cells[0].boundary[1] !== group.row.boundary[1]
      || cells.reduce((sum, cell) => sum + cell.count, 0) !== group.row.count) return null;
  const start = locate(cells, group.offset);
  let skip = start.offset;
  let next = start.index + 1;
  // Leave room for a few new posts ahead of the page during this request.
  if (skip < 5 && cells[next]?.count <= 32) {
    skip += cells[next].count;
    next++;
  }
  const upper = cells[next]?.boundary ?? groups[group.index + 1]?.boundary;
  return { upper, skip };
}

// Recompute the rank of the exact same boundary using the snapshot that
// supplied the posts. Repacking a group replaces its key, requiring a retry.
function rankAbove(position, groupKey, row, upper, keys) {
  if (!upper) return 0;
  let above = 0;
  for (let i = position.groups.length - 1; i >= 0; i--) {
    const group = position.groups[i];
    if (group.key !== groupKey) {
      above += group.count;
      continue;
    }
    const next = position.groups[i + 1]?.boundary;
    if (next?.[0] === upper[0] && next[1] === upper[1]) return above;
    if (!row) return null;
    const cells = orderedEntries(row.cells_json, 3, keys);
    for (let j = cells.length - 1; j >= 0; j--) {
      above += cells[j].count;
      if (cells[j].boundary[0] === upper[0] && cells[j].boundary[1] === upper[1]) return above;
    }
    return null;
  }
  return null;
}

export async function readRankedPage(db, archives, excluded, page, pageSize, columns, metadata, state) {
  if (!archives.length || archives.length > MAX_ARCHIVES) return null;
  const keys = archiveCountKeys(archives);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (state?.mode !== "public") return null;
    try {
      const position = pagePosition(state, keys, page, pageSize);
      const groupKey = position.group.row.key;
      const group = db.prepare(groupSql).bind(groupKey);
      const { results: [row] } = await group.all();
      const anchor = row && anchorFor(position, row, keys);
      if (!anchor) {
        state = (await db.prepare(rankStateSql).all()).results[0];
        continue;
      }
      if (anchor.skip > MAX_CELL_SCAN) return null;
      const results = await db.batch([
        db.prepare(rankStateSql), group, db.prepare(publicSql), ...metadata,
        rankedWindow(db, archives, columns, anchor.upper, anchor.skip + pageSize + 4),
      ]);
      const [{ results: [now] }, { results: [latestGroup] }, { results: publicRows }] = results;
      if (now?.mode !== "public") return null;
      const selected = publicRows.map(row => row.archive_key)
        .filter(key => excluded ? !excluded.includes(key) : key === archives[0]);
      if (selected.length !== archives.length || selected.some(key => !archives.includes(key))) return null;
      const current = now.revision === state.revision ? position : pagePosition(now, keys, page, pageSize);
      const above = current === position ? position.offset - anchor.skip
        : rankAbove(current, groupKey, latestGroup, anchor.upper, keys);
      const posts = results.at(-1);
      const skip = current.offset - above;
      if (above !== null && skip >= 0 && skip + current.count <= posts.results.length) {
        const slice = posts.results.slice(skip, skip + current.count);
        return { page: current.page, total: current.total, revision: now.revision, results: [...results.slice(3, -1), { results: slice }] };
      }
      state = now;
    } catch (error) {
      if (error instanceof SyntaxError || error.message.startsWith("Invalid rank")
          || error.message === "Rank outside directory" || error instanceof TypeError) return null;
      throw error;
    }
  }
  return null;
}
