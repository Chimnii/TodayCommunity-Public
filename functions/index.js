import { onRequestGet as loadArchive } from "./api/archive.js";
import { servePublicDocument } from "./_public-page.js";

export function onRequestGet(context) {
  return servePublicDocument(context, loadArchive);
}

export function onRequestHead(context) {
  return servePublicDocument(context, loadArchive);
}
