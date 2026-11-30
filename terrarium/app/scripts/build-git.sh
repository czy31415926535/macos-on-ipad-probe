#!/bin/bash
# Build libgit2, libssh2 and mbedTLS (D64) as static libraries for iOS into
# vendor/git/<platform>/{include,lib}: iphoneos and iphonesimulator (arm64).
# A no-op when they are built from the pinned versions.
#
# libgit2 has no TLS of its own: https:// goes through URLSession
# (Sources/Git/GitHTTP.swift). mbedTLS is only libssh2's crypto.
#
#   scripts/build-git.sh                       both platforms
#   PLATFORMS=iphonesimulator scripts/build-git.sh
set -euo pipefail
cd "$(dirname "$0")/.."

MBEDTLS=3.6.7
LIBSSH2=1.11.1
LIBGIT2=1.9.7
MIN_IOS=27.0
PLATFORMS="${PLATFORMS:-iphoneos iphonesimulator}"
STAMP="mbedtls-$MBEDTLS libssh2-$LIBSSH2 libgit2-$LIBGIT2 ios-$MIN_IOS"

done=1
for PLATFORM in $PLATFORMS; do
  [ "$(cat "vendor/git/$PLATFORM/.stamp" 2>/dev/null)" = "$STAMP" ] || done=0
done
[ "$done" = 1 ] && exit 0

command -v cmake >/dev/null || { echo "build-git.sh needs cmake (brew install cmake)" >&2; exit 1; }
CACHE="$HOME/.cache/terrarium-git"
DL="$CACHE/dl"
SRC="$CACHE/src"
mkdir -p "$DL" "$SRC"

fetch() { # url file sha256
  local url=$1 file=$DL/$2 sum=$3
  [ -f "$file" ] || curl -sSfL -o "$file" "$url"
  echo "$sum  $file" | shasum -a 256 -c --quiet - || { echo "checksum mismatch: $file" >&2; exit 1; }
  local dir; dir=$(tar tf "$file" | head -1 | cut -d/ -f1)
  [ -d "$SRC/$dir" ] || tar xf "$file" -C "$SRC"
}
fetch https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-$MBEDTLS/mbedtls-$MBEDTLS.tar.bz2 \
  mbedtls-$MBEDTLS.tar.bz2 a7e8bcbec0e6f761b4af24f25677626b35f762f68eef79c08677a363212d11f6
fetch https://github.com/libssh2/libssh2/releases/download/libssh2-$LIBSSH2/libssh2-$LIBSSH2.tar.gz \
  libssh2-$LIBSSH2.tar.gz d9ec76cbe34db98eec3539fe2c899d26b0c837cb3eb466a56b0f109cabf658f7
fetch https://github.com/libgit2/libgit2/archive/refs/tags/v$LIBGIT2.tar.gz \
  libgit2-$LIBGIT2.tar.gz 1a4fbe7589e814777ae76b64734ad80f4ecad22cd33a22682a2aaea4ae5375e7

JOBS=$(sysctl -n hw.ncpu)
for PLATFORM in $PLATFORMS; do
  PREFIX="$PWD/vendor/git/$PLATFORM"
  [ "$(cat "$PREFIX/.stamp" 2>/dev/null)" = "$STAMP" ] && continue
  BUILD="$CACHE/build-$PLATFORM"
  rm -rf "$PREFIX" "$BUILD"
  mkdir -p "$BUILD"
  COMMON=(
    -DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_SYSROOT="$PLATFORM" -DCMAKE_OSX_ARCHITECTURES=arm64
    -DCMAKE_OSX_DEPLOYMENT_TARGET=$MIN_IOS -DCMAKE_BUILD_TYPE=MinSizeRel
    -DCMAKE_INSTALL_PREFIX="$PREFIX" -DBUILD_SHARED_LIBS=OFF
    -DCMAKE_FIND_ROOT_PATH="$PREFIX" -DCMAKE_PREFIX_PATH="$PREFIX"
  )
  build() { # name srcdir args...
    local name=$1 dir=$2; shift 2
    echo "building $name for $PLATFORM" >&2
    cmake -S "$dir" -B "$BUILD/$name" "${COMMON[@]}" "$@" > "$BUILD/$name.log" 2>&1 || { tail -30 "$BUILD/$name.log"; exit 1; }
    cmake --build "$BUILD/$name" -j "$JOBS" >> "$BUILD/$name.log" 2>&1 || { grep -E 'error' "$BUILD/$name.log" | head -20; exit 1; }
    cmake --install "$BUILD/$name" >> "$BUILD/$name.log" 2>&1
  }
  build mbedtls "$SRC/mbedtls-$MBEDTLS" -DENABLE_PROGRAMS=OFF -DENABLE_TESTING=OFF -DUSE_SHARED_MBEDTLS_LIBRARY=OFF
  build libssh2 "$SRC/libssh2-$LIBSSH2" \
    -DCRYPTO_BACKEND=mbedTLS -DMBEDTLS_INCLUDE_DIR="$PREFIX/include" -DMBEDCRYPTO_LIBRARY="$PREFIX/lib/libmbedcrypto.a" \
    -DBUILD_STATIC_LIBS=ON -DBUILD_EXAMPLES=OFF -DBUILD_TESTING=OFF -DENABLE_ZLIB_COMPRESSION=OFF
  # pkg-config would find the Mac's libssh2 (Homebrew); point it at ours.
  PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig" PKG_CONFIG_PATH="" \
  build libgit2 "$SRC/libgit2-$LIBGIT2" \
    -DBUILD_TESTS=OFF -DBUILD_CLI=OFF -DBUILD_EXAMPLES=OFF \
    -DUSE_HTTPS=OFF -DUSE_SSH=libssh2 -DUSE_NTLMCLIENT=OFF -DUSE_GSSAPI=OFF \
    -DUSE_BUNDLED_ZLIB=OFF -DREGEX_BACKEND=builtin -DUSE_HTTP_PARSER=builtin
  grep -q 'SSH, using libssh2' "$BUILD/libgit2.log" || { echo "libgit2 was built without libssh2" >&2; exit 1; }
  # Only what the app links; the rest (mbedtls, mbedx509, cmake files) stays out.
  rm -rf "$PREFIX/lib/cmake" "$PREFIX/lib/pkgconfig" "$PREFIX/lib/libmbedtls.a" "$PREFIX/lib/libmbedx509.a" \
    "$PREFIX/lib/libeverest.a" "$PREFIX/lib/libp256m.a" "$PREFIX/share" "$PREFIX/bin"
  echo "$STAMP" > "$PREFIX/.stamp"
done
