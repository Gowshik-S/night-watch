import type { ActivityItem } from "../../state/types.js";

const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 19);

/** The newest items first. */
export function ActivityFeed({
  title,
  items,
  empty,
}: {
  readonly title: string;
  readonly items: readonly ActivityItem[];
  readonly empty: string;
}) {
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      {items.length === 0 ? (
        <p className="empty">{empty}</p>
      ) : (
        <ol className="feed">
          {[...items].reverse().map((item) => (
            <li key={item.id}>
              <time>{clock(item.atMs)}</time> {item.text}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
