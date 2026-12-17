#!/bin/sh
# Only on removal: an upgrade keeps the link postinst made.
if [ "$1" = remove ] || [ "$1" = purge ]; then
  if [ "$(readlink /usr/bin/opengitdesktop)" = OpenGitDesktop ]; then
    rm -f /usr/bin/opengitdesktop
  fi
fi
