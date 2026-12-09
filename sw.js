// 앱 파일을 휴대폰에 저장해 두고, 인터넷이 느리거나 없어도 앱 화면이 바로 열리게 한다.
// 인터넷이 되면 새 파일을 받고(브라우저 캐시도 확인), 안 되면 저장본을 쓴다.
// Gemini 요청 같은 다른 사이트 요청은 건드리지 않는다.

const CACHE = "story-chatbot-v3";
const FILES = ["./", "index.html", "engine.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // 인터넷이 되면 항상 새 파일(업데이트가 바로 반영), 안 되면 저장본
  e.respondWith(caches.open(CACHE).then(cache =>
    fetch(e.request, { cache: "no-cache" }).then(res => {
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    }).catch(async () => (await cache.match(e.request, { ignoreSearch: true })) || Response.error())
  ));
});
