export function Counts({ add, del, className = '' }: { add: number; del: number; className?: string }) {
  return (
    <span className={`font-mono text-[12.5px] tabular-nums ${className}`}>
      <span className="text-add">+{add}</span> <span className="text-del-count">-{del}</span>
    </span>
  );
}
