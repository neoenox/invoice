import { spawn } from 'node:child_process';
import path from 'node:path';
import { createApp } from './app';
import { closeBrowser } from './pdf';

const dataDir = process.env.INVOICE_DATA_DIR ?? path.join(process.cwd(), 'data');
const port = Number(process.env.PORT ?? 8710);
const url = `http://127.0.0.1:${port}`;

const { app, db } = createApp(dataDir);
const server = app.listen(port, '127.0.0.1', () => {
  console.log(`請求書アプリ: ${url}`);
  console.log(`データ: ${path.resolve(dataDir)}`);
  if (process.env.NO_OPEN !== '1') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
});

let shuttingDown = false;

const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;

  // ヘッドレスブラウザとDBを閉じてから終了する。閉じ切らない場合は強制終了する。
  const force = setTimeout(() => process.exit(0), 5000);
  force.unref();

  void closeBrowser()
    .catch(() => undefined)
    .then(() => {
      server.close(() => {
        try {
          db.close();
        } catch {
          // 既に閉じられている場合は無視する。
        }
        clearTimeout(force);
        process.exit(0);
      });
    });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
