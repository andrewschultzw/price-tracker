import { useState } from 'react'
import { Package } from 'lucide-react'

/**
 * An item's picture, our own copy (server/src/routes/pictures.ts), or a plain
 * tile of the same size when it has none or it doesn't load. It says nothing
 * the name beside it doesn't, so screen readers skip it.
 */
export default function ProductPicture({ id, large = false }: { id?: string | null; large?: boolean }) {
  // Which picture didn't load, so that a new one gets its own try.
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <div
      data-testid="product-picture"
      aria-hidden="true"
      className={`flex-shrink-0 overflow-hidden rounded-lg border border-border bg-surface-hover flex items-center justify-center text-text-muted ${large ? 'w-20 h-20 sm:w-32 sm:h-32' : 'w-14 h-14'}`}
    >
      {id && id !== failed ? (
        <img
          key={id}
          src={`/api/pictures/${id}`}
          alt=""
          draggable={false}
          loading={large ? 'eager' : 'lazy'}
          onError={() => setFailed(id)}
          // Stores' pictures are made for a white page.
          className="w-full h-full object-contain bg-white"
        />
      ) : (
        <Package className={large ? 'w-8 h-8 sm:w-10 sm:h-10' : 'w-6 h-6'} />
      )}
    </div>
  )
}
