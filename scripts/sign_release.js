#!/usr/bin/env node
'use strict';

/**
 * scripts/sign_release.js — SoundBin 3.7.0 离线发版 Ed25519 签名与验签工具（零第三方依赖）
 *
 * 用法：
 *   1) 离线生成密钥对（私钥严禁提交仓库）：
 *      node scripts/sign_release.js --keygen <outDir>
 *   2) 对 SHA256.txt 签名生成 SHA256.txt.sig：
 *      node scripts/sign_release.js --sign <path/to/SHA256.txt> --key <path/to/private.pem>
 *      （也可通过环境变量 SOUNDBIN_SIGNING_KEY_PATH 指定私钥路径）
 *   3) 离线验签（默认用 src/updater.js 内置公钥，可用 --pubkey 覆盖）：
 *      node scripts/sign_release.js --verify <path/to/SHA256.txt> [--sig <path/to/SHA256.txt.sig>] [--pubkey <path/to/public.pem>]
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { RELEASE_PUBLIC_KEY_PEM, verifySha256Signature } = require('../src/updater');

function argVal(args, flag) {
  const idx = args.indexOf(flag);
  return (idx >= 0 && idx + 1 < args.length) ? args[idx + 1] : '';
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--keygen')) {
    const outDir = argVal(args, '--keygen') || path.resolve(process.cwd(), 'release-keys-offline');
    fs.mkdirSync(outDir, { recursive: true });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privPath = path.join(outDir, 'soundbin-release-private.pem');
    const pubPath = path.join(outDir, 'soundbin-release-public.pem');
    fs.writeFileSync(privPath, privPem, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(pubPath, pubPem, { encoding: 'utf8', mode: 0o644 });
    console.log('Generated Ed25519 release keypair:');
    console.log('  Private (KEEP OFFLINE, NEVER COMMIT):', privPath);
    console.log('  Public  (embed into src/updater.js) :', pubPath);
    console.log('\n' + pubPem.trim());
    return;
  }

  if (args.includes('--sign')) {
    const shaFile = argVal(args, '--sign');
    const keyPath = argVal(args, '--key') || process.env.SOUNDBIN_SIGNING_KEY_PATH || '';
    if (!shaFile || !fs.existsSync(shaFile)) {
      console.error('Error: missing or unreadable SHA256 file:', shaFile);
      process.exit(1);
    }
    if (!keyPath || !fs.existsSync(keyPath)) {
      console.error('Error: missing private key (--key or SOUNDBIN_SIGNING_KEY_PATH)');
      process.exit(1);
    }
    const data = fs.readFileSync(shaFile);
    const privKey = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
    const sig = crypto.sign(null, data, privKey);
    const sigFile = argVal(args, '--out') || `${shaFile}.sig`;
    fs.writeFileSync(sigFile, sig.toString('base64') + '\n', 'utf8');
    console.log('Signed:', sigFile);
    return;
  }

  if (args.includes('--verify')) {
    const shaFile = argVal(args, '--verify');
    const sigFile = argVal(args, '--sig') || `${shaFile}.sig`;
    const pubPath = argVal(args, '--pubkey');
    if (!shaFile || !fs.existsSync(shaFile) || !fs.existsSync(sigFile)) {
      console.error('Error: missing SHA256 file or .sig file');
      process.exit(1);
    }
    const pubPem = pubPath ? fs.readFileSync(pubPath, 'utf8') : RELEASE_PUBLIC_KEY_PEM;
    const ok = verifySha256Signature(fs.readFileSync(shaFile), fs.readFileSync(sigFile), pubPem);
    console.log(ok ? 'VERIFY OK' : 'VERIFY FAILED');
    process.exit(ok ? 0 : 2);
  }

  console.log('Usage: node scripts/sign_release.js [--keygen <dir> | --sign <SHA256.txt> --key <priv.pem> | --verify <SHA256.txt>]');
}

main();
