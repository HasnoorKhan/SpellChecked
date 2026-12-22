# SpellChecked - build the C engine and web server
#
#   make          build ./spellcheck
#   make run      build and start the website on http://localhost:8080
#   make clean    remove the compiled program
#
# On Windows (MinGW) use build.bat instead.

CC      ?= gcc
CFLAGS  ?= -O2 -std=c11 -Wall -Wextra -pedantic
LDFLAGS ?= -pthread
SRC      = main.c spell_checker.c dictionary.c suggestion.c

spellcheck: $(SRC) spell_checker.h dictionary.h suggestion.h
	$(CC) $(CFLAGS) -D_POSIX_C_SOURCE=200809L -o $@ $(SRC) $(LDFLAGS)

run: spellcheck
	./spellcheck

clean:
	rm -f spellcheck spellcheck.exe

.PHONY: run clean
