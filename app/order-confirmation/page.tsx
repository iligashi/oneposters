'use client'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { useCartStore } from '@/lib/cart-store'

/** Stripe Checkout returns here after a successful card payment. */
export default function OrderConfirmation() {
  const clearCart = useCartStore(s => s.clear)
  const [orderNumber, setOrderNumber] = useState('')
  useEffect(() => {
    const order = new URLSearchParams(window.location.search).get('order') ?? ''
    // The bag is kept until payment succeeds, so a cancelled payment can be retried.
    if (/^OP-[A-Z0-9]{6,12}$/.test(order)) { setOrderNumber(order); clearCart() }
  }, [clearCart])
  return <main className="checkout-page"><div className="confirmation"><div className="confetti">✦</div><p className="kicker">Order confirmed</p><h1>Good things<br/><i>are on the way.</i></h1><p>{orderNumber ? `Thank you, your payment for ${orderNumber} was received. ` : ''}Your order is being prepared in the studio.</p><Link className="blue-button" href="/shop">Keep shopping <ArrowRight/></Link></div></main>
}
