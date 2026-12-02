// 撮影空模様：アプリとして開いたときの下準備（画面の部品を端末に覚えさせる）
// 天気の予報や地名検索は毎回インターネットから最新を取りに行き、ここでは覚えません。
const VERSION = "v30";
const SHELL = ["./", "index.html", "areas.json", "suncalc.js", "star.js?v=2", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// 自分のページの部品：まずネットから最新を取り、つながらないときは覚えておいたものを使う
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    // 端末に残った古い写しを使わず、毎回「新しくなっていないか」を確かめてから取る
    fetch(e.request, { cache: "no-cache" }).then((res) => {
      const copy = res.clone();
      caches.open(VERSION).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then((r) => r || caches.match("index.html")))
  );
});
