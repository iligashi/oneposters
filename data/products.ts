export type Product = { slug: string; title: string; category: string; price: number; image: string; colors: string[]; sizes: string[]; orientation: 'Portrait' | 'Landscape'; description: string; orderable?: boolean; pending?: boolean }
const images = ['https://images.unsplash.com/photo-1549490349-8643362247b5?auto=format&fit=crop&w=900&q=85','https://images.unsplash.com/photo-1519608487953-e999c86e7455?auto=format&fit=crop&w=900&q=85','https://images.unsplash.com/photo-1528360983277-13d401cdc186?auto=format&fit=crop&w=900&q=85','https://images.unsplash.com/photo-1550745165-9bc0b252726f?auto=format&fit=crop&w=900&q=85','https://images.unsplash.com/photo-1497250681960-ef046c08a56e?auto=format&fit=crop&w=900&q=85','https://images.unsplash.com/photo-1561214115-f2f134cc4912?auto=format&fit=crop&w=900&q=85']
const seeds: [string,string][] = [['Soft Geometry','Art'],['After Hours','Typography'],['Tokyo Study','Japanese'],['Kitchen Notes','Kitchen'],['Blue Hour','Botanical'],['Sunday Bloom','Botanical'],['Cut Paper','Art'],['Studio 04','Fashion'],['Little Orbit','Kids'],['Grid Study','Typography'],['Red Practice','Art'],['Night Garden','Botanical'],['Tokyo Rain','Japanese'],['Daily Form','Typography'],['Fruit Bowl','Kitchen'],['Soft Focus','Fashion'],['Cloud Study','Kids'],['Still Life 02','Art'],['Greenhouse','Botanical'],['Mono Type','Typography']]
export const products: Product[] = seeds.map(([title, category], index) => ({ slug: title.toLowerCase().replaceAll(' ','-'), title, category, price: 28 + (index % 6) * 4, image: images[index % images.length], colors: ['Blue','Cream', index % 2 ? 'Red' : 'Green'], sizes: ['A4','A3','30×40','50×70'], orientation: index % 3 === 0 ? 'Landscape' : 'Portrait', description: 'A considered print for a room with something to say. Printed on archival stock and made to live with.' }))
export const categories = ['Fashion','Japanese','Art','Kitchen','Kids','Botanical','Typography']
export const getProduct = (slug: string) => products.find(product => product.slug === slug)

/**
 * The built-in catalog as placeholders, shown only until the live catalog loads (or if it cannot).
 * Its prices and slugs are not the shop's real ones, so cards built from it hide the price and
 * cannot be added to the bag.
 */
export const placeholderProducts: Product[] = products.map(product => ({ ...product, pending: true }))
