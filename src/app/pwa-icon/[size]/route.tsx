import { ImageResponse } from "next/og";

/**
 * ホーム画面アイコン(PNG)。白地に深い緑の角丸と「T」。外部素材・個人情報・秘密値は使わない。
 * /pwa-icon/180(iPhone) /192 /512(Android・manifest)。?maskable=1 は余白を広く取った版。
 */
const SIZES = new Set([180, 192, 512]);

export async function GET(request: Request, ctx: { params: Promise<{ size: string }> }) {
  const { size: raw } = await ctx.params;
  const size = Number(raw);
  if (!SIZES.has(size)) return new Response("Not Found", { status: 404 });
  const maskable = new URL(request.url).searchParams.get("maskable") === "1";
  const inset = Math.round(size * (maskable ? 0.16 : 0.08));
  const box = size - inset * 2;
  return new ImageResponse(
    (
      <div style={{ width: size, height: size, display: "flex", alignItems: "center", justifyContent: "center", background: "#ffffff" }}>
        <div
          style={{
            width: box,
            height: box,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "#245c47",
            borderRadius: maskable ? 0 : Math.round(box * 0.22),
            color: "#ffffff",
            fontSize: Math.round(box * 0.62),
            fontWeight: 700,
          }}
        >
          T
        </div>
      </div>
    ),
    { width: size, height: size, headers: { "Cache-Control": "public, max-age=86400" } }
  );
}
