export default function Loading() {
  return (
    <div className="wrap py-20 min-h-screen" role="status">
      <span className="sr-only">Loading ezPos</span>
      <div className="w-1/3 rounded-xl h-12 bg-slate-100" />
      <div className="rounded-xl h-64 mt-8 bg-slate-50" />
    </div>
  );
}
