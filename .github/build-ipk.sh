#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-only
#
# HomeProxy Extended package builder.
# The LuCI frontend is maintained here; sing-box-extended is supplied by upstream.

set -o errexit
set -o pipefail

PKG_MGR="${1:-apk}"
RELEASE_TYPE="${2:-snapshot}"

export PKG_SOURCE_DATE_EPOCH="$(date "+%s")"
export SOURCE_DATE_EPOCH="$PKG_SOURCE_DATE_EPOCH"

BASE_DIR="$(cd "$(dirname "$0")"; pwd)"
PKG_DIR="$BASE_DIR/.."

function get_mk_value() {
	awk -F "$1:=" '{print $2}' "$PKG_DIR/Makefile" | xargs
}

PKG_NAME="$(get_mk_value "PKG_NAME")"
if [ "$RELEASE_TYPE" == "release" ]; then
	PKG_VERSION="$(get_mk_value "PKG_VERSION")"
	if [ -z "$PKG_VERSION" ]; then
		PKG_VERSION="${GITHUB_REF_NAME#v}"
	fi
	if [ -z "$PKG_VERSION" ]; then
		PKG_VERSION="$PKG_SOURCE_DATE_EPOCH~$(git -C "$PKG_DIR" rev-parse --short HEAD)"
	fi
else
	PKG_VERSION="$PKG_SOURCE_DATE_EPOCH~$(git -C "$PKG_DIR" rev-parse --short HEAD)"
fi

TEMP_DIR="$(mktemp -d -p "$BASE_DIR")"
TEMP_PKG_DIR="$TEMP_DIR/$PKG_NAME"
mkdir -p "$TEMP_PKG_DIR/lib/upgrade/keep.d/"
mkdir -p "$TEMP_PKG_DIR/usr/lib/lua/luci/i18n/"
mkdir -p "$TEMP_PKG_DIR/www/"
if [ "$PKG_MGR" == "apk" ]; then
	mkdir -p "$TEMP_PKG_DIR/lib/apk/packages/"
else
	mkdir -p "$TEMP_PKG_DIR/CONTROL/"
fi

cp -fpR "$PKG_DIR/htdocs"/* "$TEMP_PKG_DIR/www/"
cp -fpR "$PKG_DIR/root"/* "$TEMP_PKG_DIR/"
# init.d script must be executable; git mode is 644 and cp -p preserves it,
# which made every apk upgrade lose +x and fail post-upgrade.
chmod 0755 "$TEMP_PKG_DIR/etc/init.d/homeproxy"
# Shell scripts must be executable regardless of git/push file modes.
chmod 0755 "$TEMP_PKG_DIR"/etc/homeproxy/scripts/*.sh

cat > "$TEMP_PKG_DIR/lib/upgrade/keep.d/$PKG_NAME" <<-EOF
/etc/homeproxy/certs/
/etc/homeproxy/ruleset/
/etc/homeproxy/resources/direct_list.txt
/etc/homeproxy/resources/proxy_list.txt
EOF

po2lmo "$PKG_DIR/po/zh_Hans/homeproxy.po" "$TEMP_PKG_DIR/usr/lib/lua/luci/i18n/homeproxy.zh-cn.lmo"

if [ "$PKG_MGR" == "apk" ]; then
	find "$TEMP_PKG_DIR" -type f,l -printf '/%P\n' | sort > "$TEMP_PKG_DIR/lib/apk/packages/$PKG_NAME.list"
	echo "/etc/config/homeproxy" >> "$TEMP_PKG_DIR/lib/apk/packages/$PKG_NAME.conffiles"
	while IFS= read -r file; do
		[ -f "$TEMP_PKG_DIR/$file" ] || continue
		sha256sum "$TEMP_PKG_DIR/$file" | sed "s,$TEMP_PKG_DIR/,," >> "$TEMP_PKG_DIR/lib/apk/packages/$PKG_NAME.conffiles_static"
	done < "$TEMP_PKG_DIR/lib/apk/packages/$PKG_NAME.conffiles"

	cat > "$TEMP_DIR/post-install" <<EOF
#!/bin/sh
[ "\${IPKG_NO_SCRIPT}" = "1" ] && exit 0
[ -s "\${IPKG_INSTROOT}/lib/functions.sh" ] || exit 0
. "\${IPKG_INSTROOT}/lib/functions.sh"
export root="\${IPKG_INSTROOT}"
export pkgname="$PKG_NAME"
add_group_and_user
chmod 0755 "\${IPKG_INSTROOT}/etc/init.d/homeproxy" 2>/dev/null
# Remove stale .apk-new leftovers for non-config files; only the UCI
# config is a conffile and may legitimately produce .apk-new.
find "\${IPKG_INSTROOT}/etc/homeproxy" "\${IPKG_INSTROOT}/usr/share/rpcd" -name '*.apk-new' -exec rm -f {} + 2>/dev/null
default_postinst
[ -n "\${IPKG_INSTROOT}" ] || {
	rm -f /tmp/luci-indexcache.*
	rm -rf /tmp/luci-modulecache/
	killall -HUP rpcd 2>/dev/null
	exit 0
}
EOF

	cat > "$TEMP_DIR/post-upgrade" <<EOF
#!/bin/sh
export PKG_UPGRADE=1
[ "\${IPKG_NO_SCRIPT}" = "1" ] && exit 0
[ -s "\${IPKG_INSTROOT}/lib/functions.sh" ] || exit 0
. "\${IPKG_INSTROOT}/lib/functions.sh"
export root="\${IPKG_INSTROOT}"
export pkgname="$PKG_NAME"
add_group_and_user
chmod 0755 "\${IPKG_INSTROOT}/etc/init.d/homeproxy" 2>/dev/null
# Remove stale .apk-new leftovers for non-config files; only the UCI
# config is a conffile and may legitimately produce .apk-new.
find "\${IPKG_INSTROOT}/etc/homeproxy" "\${IPKG_INSTROOT}/usr/share/rpcd" -name '*.apk-new' -exec rm -f {} + 2>/dev/null
default_postinst
[ -n "\${IPKG_INSTROOT}" ] || {
	rm -f /tmp/luci-indexcache.*
	rm -rf /tmp/luci-modulecache/
	killall -HUP rpcd 2>/dev/null
	exit 0
}
EOF

	cat > "$TEMP_DIR/pre-deinstall" <<EOF
#!/bin/sh
[ -s "\${IPKG_INSTROOT}/lib/functions.sh" ] || exit 0
. "\${IPKG_INSTROOT}/lib/functions.sh"
export root="\${IPKG_INSTROOT}"
export pkgname="$PKG_NAME"
default_prerm
EOF

	apk mkpkg \
		--info "name:$PKG_NAME" \
		--info "version:$PKG_VERSION" \
		--info "description:HomeProxy LuCI frontend for sing-box-extended" \
		--info "arch:noarch" \
		--info "origin:https://github.com/Joshuagpt/homeproxy" \
		--info "url:https://github.com/Joshuagpt/homeproxy" \
		--info "maintainer:Joshuagpt" \
		--info "provides:" \
		--info "replaces:luci-app-homeproxy" \
		--script "post-install:$TEMP_DIR/post-install" \
		--script "post-upgrade:$TEMP_DIR/post-upgrade" \
		--script "pre-deinstall:$TEMP_DIR/pre-deinstall" \
		--info "depends:libc sing-box-extended firewall4 kmod-nft-tproxy ucode-mod-digest !luci-app-homeproxy" \
		--files "$TEMP_PKG_DIR" \
		--output "$TEMP_DIR/${PKG_NAME}_${PKG_VERSION}.apk"

	mv "$TEMP_DIR/${PKG_NAME}_${PKG_VERSION}.apk" "$BASE_DIR/${PKG_NAME}_${PKG_VERSION}_all.apk"
else
	cat > "$TEMP_PKG_DIR/CONTROL/control" <<EOF
Package: $PKG_NAME
Version: $PKG_VERSION
Depends: libc, sing-box-extended, firewall4, kmod-nft-tproxy, ucode-mod-digest
Conflicts: luci-app-homeproxy
Replaces: luci-app-homeproxy
Source: https://github.com/Joshuagpt/homeproxy
SourceName: $PKG_NAME
Section: luci
SourceDateEpoch: $PKG_SOURCE_DATE_EPOCH
Maintainer: Joshuagpt
Architecture: all
Installed-Size: TO-BE-FILLED-BY-IPKG-BUILD
Description: HomeProxy LuCI frontend for sing-box-extended
EOF
	chmod 0644 "$TEMP_PKG_DIR/CONTROL/control"
	echo "/etc/config/homeproxy" > "$TEMP_PKG_DIR/CONTROL/conffiles"

	cat > "$TEMP_PKG_DIR/CONTROL/postinst" <<'EOF'
#!/bin/sh
[ "${IPKG_NO_SCRIPT}" = "1" ] && exit 0
[ -s "${IPKG_INSTROOT}/lib/functions.sh" ] || exit 0
. "${IPKG_INSTROOT}/lib/functions.sh"
default_postinst "$0" "$@"
EOF
	chmod 0755 "$TEMP_PKG_DIR/CONTROL/postinst"

	cat > "$TEMP_PKG_DIR/CONTROL/postinst-pkg" <<EOF
#!/bin/sh
[ -n "\${IPKG_INSTROOT}" ] || {
	(. /etc/uci-defaults/$PKG_NAME) && rm -f /etc/uci-defaults/$PKG_NAME
	rm -f /tmp/luci-indexcache
	rm -rf /tmp/luci-modulecache/
	exit 0
}
EOF
	chmod 0755 "$TEMP_PKG_DIR/CONTROL/postinst-pkg"

	cat > "$TEMP_PKG_DIR/CONTROL/prerm" <<'EOF'
#!/bin/sh
[ -s "${IPKG_INSTROOT}/lib/functions.sh" ] || exit 0
. "${IPKG_INSTROOT}/lib/functions.sh"
default_prerm "$0" "$@"
EOF
	chmod 0755 "$TEMP_PKG_DIR/CONTROL/prerm"

	ipkg-build -m "" "$TEMP_PKG_DIR" "$TEMP_DIR"
	mv "$TEMP_DIR/${PKG_NAME}_${PKG_VERSION}_all.ipk" "$BASE_DIR/${PKG_NAME}_${PKG_VERSION}_all.ipk"
fi

rm -rf "$TEMP_DIR"
