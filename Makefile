.PHONY: build check check-host check-relay package
PYTHON ?= python3
JCO ?= npx --yes @bytecodealliance/jco@1.37.0

build:
	$(JCO) componentize dev/src/index.mjs --bundle-config dev/bundle.mjs --bundle --cwd . --disable all --enable clocks --enable random --enable stdio --wit wasm/tipgram.wit --world-name tipgram -o wasm/module.wasm

check:
	node --check dev/src/index.mjs
	node --check static/app.js
	node --check static/view.js
	node --check static/bridge.js
	node --test dev/test/*.test.mjs

check-host:
	$(PYTHON) -m pytest -o addopts= -q --confcutdir=dev/test dev/test/test_component.py

check-relay: package
	sh dev/integration/run.sh

package:
	$(PYTHON) dev/package.py
