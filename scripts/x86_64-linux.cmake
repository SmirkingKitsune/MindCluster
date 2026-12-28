# Build for x86-64 on a Linux machine with another processor, such as a DGX Spark:
#   cmake -S . -B build/x64 --toolchain scripts/x86_64-linux.cmake -DMC_SYSROOT=FOLDER
# FOLDER holds the libraries that x64_packages.py unpacked. See "Build for x86-64" in
# docs/operations.md.
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR x86_64)
set(CMAKE_CXX_COMPILER x86_64-linux-gnu-g++)
set(CMAKE_LIBRARY_ARCHITECTURE x86_64-linux-gnu)

set(MC_SYSROOT "" CACHE PATH "Folder with the unpacked x86-64 packages")
# CMake's own compiler checks read this file again, without the cache.
set(CMAKE_TRY_COMPILE_PLATFORM_VARIABLES MC_SYSROOT)
if(NOT EXISTS "${MC_SYSROOT}/usr/include/${CMAKE_LIBRARY_ARCHITECTURE}/curl/curl.h")
  message(FATAL_ERROR "Set MC_SYSROOT to the folder x64_packages.py filled.")
endif()
get_filename_component(sysroot "${MC_SYSROOT}" ABSOLUTE)
set(CMAKE_FIND_ROOT_PATH "${sysroot}")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)
# Header paths reach the binaries through assertions, so leave this machine's out.
set(CMAKE_CXX_FLAGS_INIT
  "-isystem ${sysroot}/usr/include/${CMAKE_LIBRARY_ARCHITECTURE} -ffile-prefix-map=${sysroot}=.")
# libcurl's own dependencies aren't in the folder. The target machine has them.
set(CMAKE_EXE_LINKER_FLAGS_INIT "-Wl,--allow-shlib-undefined")
