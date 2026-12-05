"use client";

import { useEffect, useState } from "react";

import { DotMatrix } from "./dots";
import { marquee } from "./paints";

/*
 * The scrolling LED sign. Phones get a finer dot pitch so the whole message
 * fits in a few words at once instead of two letters at a time.
 */
export const Sign = ({ msg }: { msg: string }) => {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const sync = () => setNarrow(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return (
    <DotMatrix
      className="h-[84px] sm:h-[220px]"
      label={msg}
      paint={marquee(msg)}
      pitch={narrow ? 4 : 7}
      still={-1}
    />
  );
};
