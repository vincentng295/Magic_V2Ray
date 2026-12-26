//go:build !linux

package main

func protectOn() error { return nil }
func protectOff()      {}
