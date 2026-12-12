const statusElement = document.querySelector("#owner-status");
const homeLink = document.querySelector("#home-link");
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const DEFAULT_DESTINATION = "/all";

function readSafeDestination() {
  const requested = new URLSearchParams(window.location.search).get("next");
  if (!requested) {
    return DEFAULT_DESTINATION;
  }
  try {
    const destination = new URL(requested, window.location.origin);
    if (
      destination.origin !== window.location.origin ||
      destination.pathname !== DEFAULT_DESTINATION ||
      destination.search || destination.hash
    ) {
      return DEFAULT_DESTINATION;
    }
    return destination.pathname;
  } catch {
    return DEFAULT_DESTINATION;
  }
}

function fail(message) {
  statusElement.textContent = message;
  statusElement.dataset.kind = "error";
  homeLink.hidden = false;
}

async function exchangeToken() {
  const hash = new URLSearchParams(window.location.hash.slice(1));
  const token = String(hash.get("token") || "");
  const destination = readSafeDestination();

  if (window.location.hostname === "todaycommunity.pages.dev" && TOKEN_PATTERN.test(token)) {
    // Exchange on the production host so the host-only session cookie follows the user to the archive.
    const ownerUrl = new URL("https://todaycommunity.chiment.kr/owner/");
    ownerUrl.searchParams.set("next", destination);
    ownerUrl.hash = `token=${token}`;
    window.location.replace(ownerUrl.href);
    return;
  }

  // Remove the credential from browser history and the address bar before any request.
  window.history.replaceState(null, "", "/owner/");

  if (!TOKEN_PATTERN.test(token)) {
    fail("유효한 시크릿 링크가 아닙니다. 발급받은 주소 전체를 다시 확인해 주세요.");
    return;
  }

  try {
    const response = await fetch("/api/auth/secret/exchange", {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-TodayCommunity-Auth": "1",
      },
      body: JSON.stringify({ token }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.state !== "authenticated") {
      throw new Error(
        typeof payload?.error === "string"
          ? payload.error
          : "유효하지 않거나 만료된 시크릿 링크입니다."
      );
    }
    statusElement.textContent = "인증되었습니다. 공개 페이지로 이동합니다.";
    window.location.replace(destination);
  } catch (error) {
    fail(error.message || "시크릿 링크를 확인하지 못했습니다.");
  }
}

void exchangeToken();
