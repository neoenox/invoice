import { spawn } from 'node:child_process';
import path from 'node:path';
import { createApp } from './app';

const dataDir = process.env.INVOICE_DATA_DIR ?? path.join(process.cwd(), 'data');
const port = Number(process.env.PORT ?? 8710);
const url = `http://127.0.0.1:${port}`;

const { app } = createApp(dataDir);
const server = app.listen(port, '127.0.0.1', () => {
  console.log(`請求書アプリ: ${url}`);
  console.log(`データ: ${path.resolve(dataDir)}`);
  if (process.env.NO_OPEN !== '1') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
});

const shutdown = () => {
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
