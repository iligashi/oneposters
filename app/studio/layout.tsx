import type { Metadata } from 'next'
// Rendered per request so Next.js can apply the CSP nonce from middleware.ts
export const dynamic = 'force-dynamic'
export const metadata: Metadata={title:'Poster Studio — oneposters',description:'Upload, customise and preview a poster made from your own image.',openGraph:{images:['/og-image.svg']}}
export default function Layout({children}:{children:React.ReactNode}){return children}
