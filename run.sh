#!/bin/bash

cd /root/protra-3-stkd
tsx ./index.ts >> ./logs/"$(date +%Y-%m).log" 2>&1
