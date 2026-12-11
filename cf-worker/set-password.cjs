#!/usr/bin/env node
// 生成访问口令摘要，供 `wrangler secret put ADMIN_AUTH` 使用。
//
//   node set-password.cjs                      随机生成 24 位强口令并打印摘要
//   node set-password.cjs --password "自定义"    用指定口令生成摘要（会打印出来，注意终端记录）
//
// 输出格式：pbkdf2$sha256$<iter>$<saltB64url>$<hashB64url>
// 算法与 Worker 内 verifyPassword 一致（PBKDF2-SHA256，20000 次）。
'use strict';

const crypto = require('crypto');

const argOf = (f) => {
  const i = process.argv.indexOf(f);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const b64u = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const password = argOf('--password') || Array.from({ length: 24 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const iter = 20000;
const salt = crypto.randomBytes(16);
const hash = crypto.pbkdf2Sync(password, salt, iter, 32, 'sha256');
const spec = ['pbkdf2', 'sha256', iter, b64u(salt), b64u(hash)].join('$');

console.log('口令      :', password);
console.log('ADMIN_AUTH:', spec);
console.log('');
console.log('写入云端：');
console.log('  cd cf-worker && echo "' + spec + '" | npx wrangler secret put ADMIN_AUTH');
console.log('之后重启无需操作，下次登录用新口令。');
