import UsdcLogo from "./UsdcLogo";

function money(n: number): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Clean graded-card display — transparent slab PNG on a dark tile, name on top,
// "Insured value" + USDC value on the left, "Grade" on the right. No glow.
export default function GradedCard({
  name,
  image,
  valueUsd,
  grade,
}: {
  name: string;
  image: string;
  valueUsd: number;
  grade?: string;
}) {
  return (
    <div className="gcard">
      <div className="gcard-img">
        {image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={image} alt={name} loading="lazy" />
        ) : (
          <div className="gcard-ph">🃏</div>
        )}
      </div>
      <div className="gcard-body">
        <div className="gcard-name" title={name}>
          {name}
        </div>
        <div className="gcard-meta">
          <div>
            <span className="gcard-lbl">Insured value</span>
            <span className="gcard-val">
              <UsdcLogo size={14} />
              {money(valueUsd)}
            </span>
          </div>
          <div className="gcard-right">
            <span className="gcard-lbl">Grade</span>
            <span className="gcard-val">{grade ?? "—"}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
