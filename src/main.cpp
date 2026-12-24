#include "mc/api.hpp"
#include <csignal>
#include <fcntl.h>
#include <iostream>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
int main(int argc, char **argv) try {
    using namespace mc;
    umask(0077);
    signal(SIGPIPE, SIG_IGN);
    fs::path root = home();
    J options = J::object();
    for (int i = 1; i < argc; i++) {
        string a = argv[i];
        auto arg = [&]() {
            if (++i >= argc)
                throw std::runtime_error("Missing option value");
            return string(argv[i]);
        };
        if (a == "--data")
            root = arg();
        else if (a == "--config")
            options = J::parse(read_file(arg()));
        else if (a == "--port")
            options["port"] = std::stoi(arg());
        else if (a == "--peer-port")
            options["peer_port"] = std::stoi(arg());
        else if (a == "--fake")
            options["fake"] = true;
        else if (a == "--desktop-managed")
            options["desktop_managed"] = true;
        else if (a == "--help") {
            std::cout << "mindclusterd [--data dir] [--config file.json] [--port N] [--peer-port "
                         "N] [--fake]\nmindclusterd --version\n";
            return 0;
        } else if (a == "--version") {
            std::cout << "mindclusterd " MC_VERSION "\n";
            return 0;
        } else
            throw std::runtime_error("Unknown option " + a);
    }
    if (options.value("desktop_managed", false)) {
        // Chromium can leave debugger and IPC descriptors open across exec.
        // Close inherited descriptors before the detached service opens its own files.
        std::vector<int> inherited;
        for (const auto &fd : fs::directory_iterator("/proc/self/fd")) {
            auto number = std::stoi(fd.path().filename());
            if (number > STDERR_FILENO)
                inherited.push_back(number);
        }
        for (int fd : inherited)
            close(fd);
    }
    fs::create_directories(root);
    int lock = open((root / "daemon.lock").c_str(), O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) != 0)
        throw std::runtime_error("Cannot lock data directory");
    Config config(root, options);
    Api api(config);
    run_server(config, [&](Request &r, const Sink &emit) { return api.handle(r, emit); });
    return 0;
} catch (const std::exception &e) {
    std::cerr << "Startup failed: " << e.what() << "\n";
    return 1;
}
