const config = {
  serverExternalPackages: ['better-sqlite3'],
  experimental: { externalDir: true },
  async rewrites() {
    return [{ source: '/file', destination: '/api/file' }];
  },
};

export default config;
