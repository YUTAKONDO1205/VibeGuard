#!/bin/sh
# Stands in for a project's configure: the unit does not compile until this has
# written the header it includes.
set -eu
printf '#define TINY_LEN 32\n' > tiny-config.h
