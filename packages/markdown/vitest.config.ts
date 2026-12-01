import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          setupFiles: ['./test/setup.ts'],
          include: ['src/**/*.test.ts'],
        },
      },
      {
        resolve: { dedupe: ['react', 'react-dom'] },
        test: {
          name: 'dom',
          environment: 'happy-dom',
          setupFiles: ['./test/setup.ts'],
          server: { deps: { inline: [/@singapore-editor\//] } },
          include: ['src/**/*.test.tsx'],
        },
      },
    ],
  },
})
