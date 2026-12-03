import type { ReadonlyURLSearchParams } from 'next/navigation';

// All React pages use App Router. src/pages contains only native HTTP API routes.
declare module 'next/navigation' {
  export function usePathname(): string;
  export function useSearchParams(): ReadonlyURLSearchParams;
}
