get_filename_component(root "${CMAKE_CURRENT_LIST_DIR}/.." ABSOLUTE)
if(NOT EXISTS "${root}/.git")
  message(FATAL_ERROR "Source packages require a Git checkout with a reviewed commit.")
endif()
set(archive "${CMAKE_INSTALL_PREFIX}/source.tar")
execute_process(COMMAND git -C "${root}" archive --format=tar -o "${archive}" HEAD
                COMMAND_ERROR_IS_FATAL ANY)
file(ARCHIVE_EXTRACT INPUT "${archive}" DESTINATION "${CMAKE_INSTALL_PREFIX}")
file(REMOVE "${archive}")
