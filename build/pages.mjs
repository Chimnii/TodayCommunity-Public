import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { init, parse } from "es-module-lexer";

async function filesUnder(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Asset symlinks are not supported: ${name}`);
    if (entry.isDirectory()) files.push(...await filesUnder(join(directory, entry.name), `${name}/`));
    else if (entry.isFile()) files.push(name);
  }
  return files.sort();
}

// Only the generated .wrangler/pages-assets directory is disposable. Keep the
// source tree and stable asset URLs for existing links and local development.
export async function buildPages(repositoryRoot = fileURLToPath(new URL("../", import.meta.url))) {
  const root = await realpath(repositoryRoot);
  const source = join(root, "dashboard");
  const staging = join(root, ".wrangler");
  await mkdir(staging, { recursive: true });
  if (await realpath(staging) !== staging) throw new Error("Refusing a redirected build directory");
  const output = resolve(staging, "pages-assets");
  if (relative(root, output) !== [".wrangler", "pages-assets"].join(sep)) {
    throw new Error("Build output must stay inside the repository's .wrangler directory");
  }
  const existing = await lstat(output).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
    throw new Error("Refusing to replace a redirected or non-directory build output");
  }
  const files = await filesUnder(source);
  await rm(output, { recursive: true, force: true });
  await cp(source, output, { recursive: true });

  await init;
  const assetPaths = new Set(files.filter(file => /\.(?:js|css)$/.test(file)).map(file => `/${file}`));
  const assets = new Map();
  const visiting = new Set();
  async function fingerprint(path) {
    if (assets.has(path)) return assets.get(path);
    if (visiting.has(path)) throw new Error(`Cannot fingerprint a circular module import: ${path}`);
    visiting.add(path);

    let bytes = await readFile(join(source, path.slice(1)));
    if (path.endsWith(".js")) {
      const original = bytes.toString("utf8");
      let rewritten = original;
      const [imports] = parse(original, path);
      // Work backwards so each specifier retains its original character offsets.
      for (const { n: specifier, s: start, e: end, d: dynamic } of imports.reverse()) {
        if (dynamic !== -1 || !/^(?:\/(?!\/)|\.{1,2}\/)/.test(specifier)) continue;
        const url = new URL(specifier, `https://build.invalid${path}`);
        if (url.origin !== "https://build.invalid" || !url.pathname.endsWith(".js")) continue;
        if (!assetPaths.has(url.pathname)) throw new Error(`Missing local module in ${path}: ${specifier}`);
        const dependency = await fingerprint(url.pathname);
        const reference = JSON.stringify(`${dependency}${url.search}${url.hash}`);
        rewritten = `${rewritten.slice(0, start - 1)}${reference}${rewritten.slice(end + 1)}`;
      }
      if (rewritten !== original) bytes = Buffer.from(rewritten);
    }
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const fingerprinted = path.replace(/\.(js|css)$/, `.${hash}.$1`);
    await writeFile(join(output, fingerprinted.slice(1)), bytes);
    assets.set(path, fingerprinted);
    visiting.delete(path);
    return fingerprinted;
  }
  for (const path of assetPaths) await fingerprint(path);
  for (const file of files.filter(file => file.endsWith(".html"))) {
    const html = await readFile(join(source, file), "utf8");
    const rewritten = html.replace(/\b(src|href)=(['"])([^'"<>]+)\2/g, (attribute, name, quote, value) => {
      const url = new URL(value, `https://build.invalid/${file}`);
      if (url.origin !== "https://build.invalid" || !/\.(?:js|css)$/.test(url.pathname)) return attribute;
      const asset = assets.get(url.pathname);
      if (!asset) throw new Error(`Missing local asset in ${file}: ${value}`);
      return `${name}=${quote}${asset}${url.search}${url.hash}${quote}`;
    });
    await writeFile(join(output, file), rewritten);
  }
  return { output, assets: Object.fromEntries(assets) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildPages();
  console.log(`Built Pages assets in ${result.output} (${Object.keys(result.assets).length} fingerprinted JS/CSS files)`);
}
