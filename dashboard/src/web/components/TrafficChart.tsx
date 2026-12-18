import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { WaveSpan } from "../../state/selectors.js";
import type { TrafficPoint } from "../../state/types.js";

const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 19);

const SERVED = "served";
const LIMITED = "turned away by a limit (429)";

/**
 * Requests per second, with each wave labelled by what Night Watch thinks it is. Served and refused
 * (429) requests are stacked, so a flood that has been slowed down still shows at its full height.
 */
export function TrafficChart({
  traffic,
  waves,
}: {
  readonly traffic: readonly TrafficPoint[];
  readonly waves: readonly WaveSpan[];
}) {
  if (traffic.length === 0) {
    return <p className="empty">No traffic counted yet.</p>;
  }
  const first = traffic[0]?.atMs ?? 0;
  const last = traffic.at(-1)?.atMs ?? 0;
  const visible = waves.filter((wave) => wave.toMs >= first && wave.fromMs <= last);
  return (
    <div className="chart">
      <ResponsiveContainer width="100%" height={244}>
        <AreaChart data={[...traffic]} margin={{ top: 24, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="#1f2a3a" strokeDasharray="3 3" />
          <XAxis
            dataKey="atMs"
            type="number"
            domain={["dataMin", "dataMax"]}
            tickFormatter={clock}
            stroke="#7d8ba1"
          />
          <YAxis stroke="#7d8ba1" width={48} />
          <Tooltip
            labelFormatter={(value) => clock(Number(value))}
            formatter={(value, name) => [`${Number(value).toFixed(1)} req/s`, String(name)]}
            contentStyle={{ background: "#121a26", border: "1px solid #2a3850" }}
          />
          <Legend height={24} />
          {visible.map((wave) => (
            <ReferenceArea
              key={`${String(wave.fromMs)}-${wave.label}`}
              x1={Math.max(wave.fromMs, first)}
              x2={Math.min(wave.toMs, last)}
              fill={wave.label.startsWith("rush") ? "#2f7d5b" : "#8a4b3a"}
              fillOpacity={0.18}
              label={{ value: wave.label, position: "insideTop", fill: "#c9d4e5", fontSize: 13 }}
            />
          ))}
          <Area
            type="monotone"
            dataKey="requests"
            name={SERVED}
            stackId="rps"
            stroke="#6aa8ff"
            fill="#6aa8ff"
            fillOpacity={0.25}
            isAnimationActive={false}
          />
          <Area
            type="monotone"
            dataKey="limited"
            name={LIMITED}
            stackId="rps"
            stroke="#e3b341"
            fill="#e3b341"
            fillOpacity={0.3}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
      <p className="note">Wave labels are Night Watch&apos;s own view, not the ground truth.</p>
    </div>
  );
}
