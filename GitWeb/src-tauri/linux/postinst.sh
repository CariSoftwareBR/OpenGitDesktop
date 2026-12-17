#!/bin/sh
# The `opengitdesktop` command the Electron package installed. The binary is
# /usr/bin/OpenGitDesktop: sharing the old path would let that package's
# removal script (update-alternatives) take it away while replacing it.
ln -sf OpenGitDesktop /usr/bin/opengitdesktop
