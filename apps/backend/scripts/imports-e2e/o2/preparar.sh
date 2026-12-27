#!/bin/zsh
# Las piezas desechables de la aceptación de O2: las mismas de B1, con otro nombre.
set -eu
. ${0:A:h}/variables.sh
exec zsh ${0:A:h:h}/b1/preparar.sh
