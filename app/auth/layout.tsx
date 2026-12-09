// Rendered per request so Next.js can apply the CSP nonce from middleware.ts
export const dynamic = 'force-dynamic'

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return children
}
