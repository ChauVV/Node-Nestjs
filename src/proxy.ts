import { NextResponse, type NextRequest } from "next/server";
import { defaultLocale, locales } from "@/i18n/config";

// URL chưa có locale (vd. "/" hoặc "/lessons/x") -> chuyển sang "/vi/...".
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const hasLocale = locales.some((l) => pathname === `/${l}` || pathname.startsWith(`/${l}/`));
  if (hasLocale) return;

  request.nextUrl.pathname = `/${defaultLocale}${pathname}`;
  return NextResponse.redirect(request.nextUrl);
}

export const config = {
  // Bỏ qua file nội bộ của Next và file tĩnh (có dấu chấm, vd. favicon.ico).
  matcher: ["/((?!_next|.*\\..*).*)"],
};
