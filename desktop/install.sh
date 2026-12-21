#!/bin/bash
# Finish a MindCluster desktop installation on Linux.
#
# Chromium's sandbox needs unprivileged user namespaces or, failing that, a
# setuid root chrome-sandbox helper. Ubuntu 24.04 lets a program create user
# namespaces only if an AppArmor profile allows it. This script checks that
# only root can change the installation, gives chrome-sandbox mode 4755, and
# where AppArmor controls user namespaces installs a profile that allows them
# for this folder's MindCluster binary. Like Ubuntu's own profiles for
# Chromium-based browsers, the profile confines nothing else. It also adds
# MindCluster, with its icon, to the applications menu.
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022

profile=/etc/apparmor.d/mindcluster
# The window's X11 class and Wayland app ID are "mindcluster", from
# desktopName in package.json, so the dock matches the window to this entry.
launcher=/usr/local/share/applications/mindcluster.desktop
restrict=/proc/sys/kernel/apparmor_restrict_unprivileged_userns

usage() {
  cat <<'EOF'
Usage: install.sh [--check | --remove] [FOLDER]

  sudo ./install.sh           check the installation, fix chrome-sandbox,
                              install the AppArmor profile and add MindCluster
                              to the applications menu
  ./install.sh --check        report what install would do, changing nothing
  sudo ./install.sh --remove  unload and delete the AppArmor profile and
                              remove MindCluster from the applications menu

FOLDER is the unpacked MindCluster folder. The default is the folder that
holds this script.
EOF
}

die() {
  echo "install.sh: $*" >&2
  exit 1
}

command_line="$0${*:+ $*}"
mode=install
case ${1-} in
  --check) mode=check; shift ;;
  --remove) mode=remove; shift ;;
  -h | --help) usage; exit 0 ;;
  -*) usage >&2; exit 2 ;;
esac
[ $# -le 1 ] || { usage >&2; exit 2; }
[ "$mode" = check ] || [ "$(id -u)" -eq 0 ] || die "run as root: sudo $command_line"

if [ "$mode" = remove ]; then
  if [ -e "$profile" ]; then
    apparmor_parser -R "$profile" 2>/dev/null || true
    rm -f "$profile"
    echo "Removed $profile."
  else
    echo "There is no $profile to remove."
  fi
  if [ -e "$launcher" ]; then
    rm -f "$launcher"
    echo "Removed $launcher."
  else
    echo "There is no $launcher to remove."
  fi
  exit 0
fi

dir=$(realpath -e -- "${1:-$(dirname -- "$(realpath -e -- "$0")")}") || die "no such folder: ${1-}"
[ -d "$dir" ] || die "$dir is not a folder"
app=$dir/MindCluster
sandbox=$dir/chrome-sandbox
for file in "$app" "$sandbox"; do
  [ -f "$file" ] && [ ! -L "$file" ] || die "$file is missing or is not a regular file"
done

# The setuid helper and the profile trust whatever is at these paths, so no
# account but root may be able to change the folder, anything in it, or any
# folder above it. Group write is allowed only for the root group.
reextract="Extract the archive again with sudo, for example into /opt."
writable_by_others() {
  local uid gid perm
  read -r uid gid perm < <(stat -c '%u %g %a' -- "$1")
  [ "$uid" -ne 0 ] || (( 8#$perm & 8#002 )) || { (( 8#$perm & 8#020 )) && [ "$gid" -ne 0 ]; }
}
folder=$dir
while :; do
  ! writable_by_others "$folder" || die "$folder can be changed by an account other than root. $reextract"
  [ "$folder" = / ] && break
  folder=$(dirname -- "$folder")
done
found=$(find "$dir" \( ! -uid 0 -o \( ! -type l \( -perm -o+w -o \( -perm -g+w ! -gid 0 \) \) \) \) -print -quit)
[ -z "$found" ] || die "$found can be changed by an account other than root. $reextract"

if [ "$(stat -c %a -- "$sandbox")" = 4755 ]; then
  echo "chrome-sandbox is owned by root with mode 4755."
elif [ "$mode" = check ]; then
  echo "Would set chrome-sandbox to mode 4755."
else
  chmod 4755 "$sandbox"
  echo "Set chrome-sandbox to mode 4755."
fi

tmp=$(mktemp)
entry=$(mktemp)
trap 'rm -f "$tmp" "$entry"' EXIT

# AppArmor treats characters such as * ? [ { , " and @ in a path as patterns,
# variables or syntax, and a desktop entry treats " $ % and \ as quoting,
# field codes or escapes. Accept only paths both read literally.
literal='^/[-A-Za-z0-9._+/ ]*$'
move="Move the folder to a path of letters, digits, spaces and . _ + - characters."

icon=$dir/resources/app/assets/branding/MindCluster-256.png
if [[ ! $app =~ $literal ]]; then
  echo "A desktop entry can't name $app literally, so MindCluster is not in the applications menu. $move"
elif [ ! -f "$icon" ]; then
  echo "$icon is missing, so MindCluster is not in the applications menu."
else
  cat >"$entry" <<EOF
# Written by install.sh in $dir.
# Remove it with: sudo "$dir/install.sh" --remove
[Desktop Entry]
Type=Application
Name=MindCluster
Comment=Explore model families and manage your inference cluster
Exec="$app"
TryExec=$app
Icon=$icon
Terminal=false
Categories=Development;
StartupWMClass=mindcluster
EOF
  if cmp -s "$entry" "$launcher"; then
    echo "$launcher is installed for $app."
  elif [ "$mode" = check ]; then
    echo "Would install $launcher for $app."
  else
    install -D -m 644 -o root -g root "$entry" "$launcher"
    echo "Installed $launcher for $app."
  fi
fi

if [ ! -e "$restrict" ] || [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" != Y ] ||
  [ ! -e /etc/apparmor.d/abi/4.0 ] || ! command -v apparmor_parser >/dev/null; then
  echo "AppArmor here does not control user namespaces, so no profile is needed."
  exit 0
fi

[[ $app =~ $literal ]] || die "AppArmor can't match $app literally. $move"

cat >"$tmp" <<EOF
# Written by install.sh in $dir.
# Remove it with: sudo "$dir/install.sh" --remove
#
# This profile allows everything. It exists so that MindCluster may create the
# unprivileged user namespaces its Chromium sandbox uses.
abi <abi/4.0>,
include <tunables/global>

profile mindcluster "$app" flags=(unconfined) {
  userns,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/mindcluster>
}
EOF
apparmor_parser --skip-kernel-load --skip-cache "$tmp" >/dev/null ||
  die "AppArmor rejected the profile for $app"

if [ "$mode" = check ]; then
  if cmp -s "$tmp" "$profile"; then
    echo "$profile is installed for $app."
  else
    echo "Would install $profile for $app."
  fi
  [ "$(cat "$restrict")" = 1 ] || echo "User namespaces are not restricted now, but the profile would apply if they were."
  exit 0
fi

install -m 644 -o root -g root "$tmp" "$profile"
if ! apparmor_parser -r "$profile"; then
  rm -f "$profile"
  die "AppArmor could not load the profile, so $profile was removed."
fi
echo "Installed and loaded $profile for $app."
