export default function HoverTip({ x, y, children }: { x: number; y: number; children: React.ReactNode }): JSX.Element {
  return (
    <div
      role="presentation"
      className="pointer-events-none absolute z-20 min-w-28 -translate-x-1/2 -translate-y-full rounded-md border border-default-border bg-coal-raised px-2.5 py-1.5 text-caption shadow-floating"
      style={{ left: x, top: y - 8 }}
    >
      {children}
    </div>
  )
}
