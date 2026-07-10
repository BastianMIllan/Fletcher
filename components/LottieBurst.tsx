"use client";

import { useEffect, useState } from "react";
import { DotLottieReact } from "@lottiefiles/dotlottie-react";

// ───────────────────────────────────────────────────────────────────────────
// THE ONE LINE TO CHANGE: the reveal effect is now a designer-made animation.
// Pick the exact one you want on lottiefiles.com, then either:
//   • paste its hosted .lottie / .json URL here, or
//   • download the .lottie and drop it at  public/reveal.lottie
// Swapping the look = changing this single value. Nothing else.
// ───────────────────────────────────────────────────────────────────────────
const REVEAL_LOTTIE = "/reveal.lottie";

// Fire the burst the instant the 3D pack vanishes (matches PackOpen3D EXPLODE_AT).
const EXPLODE_AT_MS = 2250;

export default function LottieBurst() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShow(true), EXPLODE_AT_MS);
    return () => clearTimeout(t);
  }, []);

  return (
    <div className="lottieburst">
      {show && <DotLottieReact src={REVEAL_LOTTIE} autoplay loop={false} style={{ width: "100%", height: "100%" }} />}
    </div>
  );
}
