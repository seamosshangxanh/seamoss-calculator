import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('dist',{recursive:true})
writeFileSync('dist/404.html','<!doctype html><title>Not found</title>')
