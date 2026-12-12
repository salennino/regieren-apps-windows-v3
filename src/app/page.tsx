"use client";

import { useEffect, useState } from "react";
import { RegierenApp } from "@/components/regieren-app";
import { getBootstrap } from "@/lib/local-db";
import type { BootstrapData } from "@/lib/types";

// This is a fully static-exported page (no Next.js server available once
// bundled into the Android app), so the old server-side `getBootstrap()`
// call is now done on the client against IndexedDB after mount.
export default function HomePage() {
  const [bootstrap, setBootstrap] = useState<BootstrapData | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getBootstrap().then((data) => {
      if (!cancelled) setBootstrap(data);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!bootstrap) {
    return (
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "100vh", color: "var(--muted, #888)", fontFamily: "system-ui, sans-serif" }}>
        Loading Regieren…
      </div>
    );
  }

  return <RegierenApp bootstrap={bootstrap} />;
}
