import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

const SECURITY_HEADERS = [
  {
    key: 'X-Frame-Options',
    value: 'DENY',
  },
  {
    key: 'X-Content-Type-Options',
    value: 'nosniff',
  },
  {
    key: 'Referrer-Policy',
    value: 'strict-origin-when-cross-origin',
  },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=31536000; includeSubDomains',
  },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(self "https://checkout.stripe.com")',
  },
  {
    key: 'Content-Security-Policy-Report-Only',
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://js.stripe.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https://*.public.blob.vercel-storage.com https://lh3.googleusercontent.com https://upload.wikimedia.org",
      "font-src 'self' data:",
      "connect-src 'self' https://api.stripe.com https://*.public.blob.vercel-storage.com",
      "frame-src 'self' https://checkout.stripe.com https://billing.stripe.com",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self' https://checkout.stripe.com",
      "object-src 'none'",
    ].join('; '),
  },
];

const nextConfig: NextConfig = {
  // Enable React strict mode for better development experience
  reactStrictMode: true,

  // Ocultar cabecera X-Powered-By (Seguridad S1 A10)
  poweredByHeader: false,

  // Cabeceras HTTP de seguridad globales (Seguridad S1 A10)
  async headers() {
    return [
      {
        source: '/:path*',
        headers: SECURITY_HEADERS,
      },
    ];
  },

  // Vercel Skew Protection (routes older client sessions to matching build chunks)
  deploymentId: process.env.VERCEL_DEPLOYMENT_ID || undefined,

  // Vercel Blob - allow images from blob storage
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.public.blob.vercel-storage.com',
      },
    ],
  },

  // Server external packages with native/binary assets (must not be bundled by Turbopack)
  serverExternalPackages: ['pdf-parse', 'pdfjs-dist', '@resvg/resvg-js'],

  // La ruta del libro editorial lee templates/editorial/workbook-template.typ en
  // runtime para derivar la versión de plantilla del content_hash (cache-bust
  // automático). @vercel/nft no siempre traza ese fs.readFileSync, así que se
  // fuerza la inclusión en el bundle del serverless function.
  outputFileTracingIncludes: {
    '/api/pdf/libro-editorial/\\[id\\]': ['./templates/editorial/*.typ'],
  },

  // El compilador Typst usa fs/path dinámicos en runtime. El archivo de
  // configuración no debe formar parte del trace de la función serverless.
  outputFileTracingExcludes: {
    '/*': ['./next.config.ts'],
  },
};

export default withNextIntl(nextConfig);
