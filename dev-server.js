// Local-dev convenience only — serves this directory's static files (the
// PWA shell) over http:// so IndexedDB/Web Crypto behave consistently and
// (once added) the service worker has a real origin to register against.
// Not part of the deployed app: in production the shell is served by a
// static host (GitHub Pages/Netlify/Cloudflare Pages/etc.) and the relay in
// server.js is deployed separately — see the plan doc for why.
const express = require('express');
const path = require('path');

const app = express();
// Never hand out hidden folders/files (.git, .env, ...) or key files, even
// on this local-only server.
app.use((req, res, next) => {
  let segments;
  try { segments = decodeURIComponent(req.path).split('/'); } catch { return res.status(400).end(); }
  if (segments.some((seg) => seg.startsWith('.')) || /\.(pem|key|env)$/i.test(req.path)) {
    return res.status(404).end();
  }
  next();
});
app.use(express.static(__dirname, { dotfiles: 'deny' }));
const PORT = process.env.PORT || 8080;
app.listen(PORT, '127.0.0.1', () => {
  console.log(`Dev static server → http://localhost:${PORT}`);
});
