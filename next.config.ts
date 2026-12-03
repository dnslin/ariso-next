import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  images: { unoptimized: true },
  agentRules: false,
  // Query validation must see the original URL before Next's object conversion.
  skipProxyUrlNormalize: true,
  async rewrites() {
    return {
      beforeFiles: [
        { source: '/i/:imageId', destination: '/api/media-response' },
        {
          source: '/s/image/:token/media',
          destination: '/api/media-response',
        },
        {
          source: '/api/trash/:id/preview',
          destination: '/api/media-response',
        },
        {
          source: '/api/backups/:id/file',
          destination: '/api/media-response',
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    return ['/forgot-password', '/reset-password'].map((source) => ({
      source,
      headers: [
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'Cache-Control', value: 'no-store' },
      ],
    }));
  },
};

export default nextConfig;
