SHELL := /bin/bash
DOTFILES_DIR := $(shell dirname $(realpath $(firstword $(MAKEFILE_LIST))))
OS := $(shell uname -s | tr A-Z a-z)

export STOW_DIR = $(DOTFILES_DIR)
export XDG_CONFIG_HOME = $(HOME)/.config
export XDG_CACHE_HOME = $(HOME)/.cache
export XDG_DATA_HOME = $(HOME)/.local/share
export XDG_STATE_HOME = $(HOME)/.local/state
export PI_CODING_AGENT_DIR = $(XDG_CONFIG_HOME)/pi

ifeq ($(OS),darwin)
	export PATH := /opt/homebrew/bin:$(PATH)
	SHELL := env PATH=$(PATH) /bin/bash
else
	export PATH := /home/linuxbrew/.linuxbrew/bin/:$(XDG_DATA_HOME)/linuxbrew/bin/:$(PATH)
	export NPM_CONFIG_PREFIX := $(HOME)/.local
endif

.PHONY: all bootstrap setup link unlink crontab packages python-packages node-packages darwin linux

all: setup link crontab packages $(OS)
	chmod 700 $(XDG_CONFIG_HOME)/gnupg
	chmod 600 $(XDG_CONFIG_HOME)/gnupg/*

	mkdir -p $(XDG_CACHE_HOME)/ssh

darwin:

linux:
	[ -f $(HOME)/.hushlogin ] || touch $(HOME)/.hushlogin

setup:
	cd $(DOTFILES_DIR)/$(OS) && . ./setup.sh

ifeq ($(OS),darwin)
setup: link
link: bootstrap

bootstrap:
	cd $(DOTFILES_DIR)/darwin && . ./bootstrap.sh
else
link: setup
endif

crontab packages: setup link

link:
	for f in $$(ls -A $(DOTFILES_DIR)/runcom); do \
		tf=$(HOME)/$${f//"dot-"/"."}; \
		if [[ -e $$tf && ! -L $$tf ]]; then \
			mv -v $$tf{,.bak}; \
		fi \
	done
	mkdir -p $(XDG_CONFIG_HOME) $(HOME)/.local
	stow -v --adopt --dotfiles -t $(HOME) runcom
	stow -v --adopt -t $(XDG_CONFIG_HOME) config
	stow -v --adopt --no-folding -t $(HOME)/.local local
ifeq ($(OS),darwin)
	stow -d $(DOTFILES_DIR)/darwin -v --no-folding -t $(HOME)/.local local
endif

unlink:
	stow -v -D -t $(HOME) --dotfiles runcom
	stow -v -D -t $(XDG_CONFIG_HOME) config
	stow -v -D -t $(HOME)/.local local
ifeq ($(OS),darwin)
	stow -d $(DOTFILES_DIR)/darwin -v -D -t $(HOME)/.local local
endif
	for f in $$(ls -A $(DOTFILES_DIR)/runcom); do \
		tf=$(HOME)/$${f//"dot-"/"."}; \
		if [[ -f $${tf}.bak ]]; then \
			mv -v "$${tf}.bak" "$$tf"; \
		fi \
	done

crontab:
	crontab $(XDG_CONFIG_HOME)/crontab

packages: python-packages node-packages

python-packages:

node-packages:
	cd $(XDG_CONFIG_HOME)/pi && npm ci
	cd $(XDG_CONFIG_HOME)/pi/plugins/claude-bridge && npm ci --ignore-scripts && npm run link:roam
	cd $(XDG_CONFIG_HOME)/pi/plugins/antigravity-bridge && npm ci --ignore-scripts && npm run link:roam
	cd $(XDG_CONFIG_HOME)/pi/plugins/secret-guard && npm ci --ignore-scripts && npm run link:roam
	cd $(XDG_CONFIG_HOME)/pi/plugins/web && npm ci --ignore-scripts && npm run link:roam
	pi update --extensions
	npm install -g $(XDG_CONFIG_HOME)/pi/git/github.com/tshu-w/pi-agents
