import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const api = 'http://127.0.0.1:8710';

export default defineConfig({
  plugins: [react()],
  // パスワードのハッシュ（PBKDF2 100k 回）を作るテストが並列で走ると、
  // 既定の 10 秒ではフックが間に合わないことがある。
  test: { hookTimeout: 30_000, testTimeout: 30_000 },
  server: {
    port: 5173,
    proxy: {
      '/api': api,
      '/assets': api,
      '/fonts': api,
    },
  },
});
