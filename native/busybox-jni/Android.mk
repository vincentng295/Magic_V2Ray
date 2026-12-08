# busybox (native/busybox) + its static deps, adapted from topjohnwu/ndk-box-kitchen.
CWD_PATH := $(call my-dir)

include $(CWD_PATH)/../busybox/Android.mk
include $(CWD_PATH)/deps.mk
