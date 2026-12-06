// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
import { NextResponse, type NextRequest } from "next/server";
import { shouldFreezeP0Path } from "@/lib/p0";

export function middleware(request: NextRequest) {
  if (shouldFreezeP0Path(request.nextUrl.pathname)) {
    return NextResponse.rewrite(new URL("/p0-frozen", request.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};