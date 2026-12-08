APP_PLATFORM := android-26
APP_CFLAGS := -Oz -fomit-frame-pointer -flto
APP_LDFLAGS := -flto -Wl,--icf=all -Wl,-z,max-page-size=16384
APP_SUPPORT_FLEXIBLE_PAGE_SIZES := true
