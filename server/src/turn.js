'use strict';
// Tạo ICE servers với TURN credential tạm thời (chuẩn coturn "use-auth-secret" / TURN REST API)
const crypto = require('crypto');
const cfg = require('./config');

function iceServers(tag = 'c4r', ttlSec = 12 * 3600) {
  const list = cfg.STUN_URLS.map((u) => ({ urls: u }));
  if (cfg.TURN_HOST) list.unshift({ urls: `stun:${cfg.TURN_HOST}:${cfg.TURN_PORT}` });
  if (cfg.TURN_HOST && cfg.TURN_SECRET) {
    const username = `${Math.floor(Date.now() / 1000) + ttlSec}:${tag}`;
    const credential = crypto.createHmac('sha1', cfg.TURN_SECRET).update(username).digest('base64');
    const urls = [
      `turn:${cfg.TURN_HOST}:${cfg.TURN_PORT}?transport=udp`,
      `turn:${cfg.TURN_HOST}:${cfg.TURN_PORT}?transport=tcp`,
    ];
    if (cfg.TURN_TLS_PORT) urls.push(`turns:${cfg.TURN_HOST}:${cfg.TURN_TLS_PORT}?transport=tcp`);
    list.push({ urls, username, credential });
  }
  return list;
}

module.exports = { iceServers };
