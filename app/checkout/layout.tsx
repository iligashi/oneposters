import type { Metadata } from 'next'
// Rendered per request so Next.js can apply the CSP nonce from middleware.ts
export const dynamic = 'force-dynamic'
export const metadata: Metadata={title:'Checkout — oneposters',description:'Complete your oneposters order securely.',openGraph:{images:['/og-image.svg']}}
export default function Layout({children}:{children:React.ReactNode}){return children}
