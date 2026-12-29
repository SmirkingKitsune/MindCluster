#include "mc/core.hpp"
#include <cerrno>
#include <cstring>
#include <iostream>
#include <unistd.h>
using namespace mc;
namespace {
// `mindcluster update` runs update.py, which is installed with the daemon's other helpers.
[[noreturn]] void update(const std::vector<string> &args) {
    auto bin = fs::read_symlink("/proc/self/exe").parent_path();
    fs::path script;
    for (const auto &dir : {bin.parent_path() / "share/mindcluster", bin / "mindcluster-resources"})
        if (fs::exists(dir / "scripts/update.py")) {
            script = dir / "scripts/update.py";
            break;
        }
    require(!script.empty(), "update.py isn't installed beside mindcluster");
    std::vector<string> words{"python3", script.string()};
    words.insert(words.end(), args.begin() + 1, args.end());
    std::vector<char *> line;
    for (auto &word : words)
        line.push_back(word.data());
    line.push_back(nullptr);
    execvp("python3", line.data());
    throw std::runtime_error(string("Cannot run python3: ") + std::strerror(errno));
}
} // namespace
int main(int argc, char **argv) try {
    fs::path dir = home();
    string user = "desktop", key, url, method = "POST";
    long timeout = 120000;
    bool stream = false;
    std::vector<string> args;
    for (int i = 1; i < argc; i++) {
        string a = argv[i];
        auto next = [&]() {
            require(++i < argc, "Missing option value");
            return string(argv[i]);
        };
        if (a == "--data")
            dir = next();
        else if (a == "--user")
            user = next();
        else if (a == "--url")
            url = next();
        else if (a == "--key-file")
            key = read_file(next());
        else if (a == "--timeout") {
            auto ms = next();
            require(!ms.empty() && ms.size() <= 12 &&
                        ms.find_first_not_of("0123456789") == string::npos,
                    "--timeout takes a whole number of milliseconds");
            timeout = std::stol(ms);
        } else if (a == "--stream")
            stream = true;
        else
            args.push_back(a);
    }
    if (!args.empty() && args[0] == "--version") {
        std::cout << "mindcluster " MC_VERSION "\n";
        return 0;
    }
    if (!args.empty() && args[0] == "update")
        update(args);
    if (args.empty() || args[0] == "--help") {
        std::cout
            << R"(mindcluster [--data dir] [--user id] [--timeout ms] [--stream] command [JSON or -]
status | profiles | cards | huggingface | aliases | agents | intelligence | plan | invite | pair | unpair
users | applications | issue | limits | revoke | endpoints | engine
worker | group | transfer
history | branch | memory | edit | forget | respond | request METHOD /v1/...
mindcluster update [--check] [--yes] installs the newest release built for this machine.
--timeout limits the wait for a reply to start and each silence in a stream, not its
length. The default is 120000. 0 waits without a limit.
For a remote API use --url and --key-file together. Exit 2: input, 3: HTTP 4xx, 4: service.
)";
        return args.empty() ? 2 : 0;
    }
    string command = args[0], path = "/admin/" + command;
    size_t start = 1;
    if (command == "request") {
        require(args.size() >= 3, "Specify method and path");
        method = args[1];
        path = args[2];
        require(path.starts_with("/v1/"), "Expected /v1 path");
        start = 3;
    }
    if (command == "respond")
        path = "/v1/responses";
    bool admin = path.starts_with("/admin/");
    require(url.empty() || (!admin && !key.empty()),
            "Use --url with --key-file for public endpoints only");
    if (url.empty())
        url = read_file(dir / "endpoint");
    if (admin || key.empty())
        key = read_file(dir / (admin ? "admin.key" : "app.key"));
    while (!key.empty() && std::isspace(key.back()))
        key.pop_back();
    J body = method == "POST" ? J::object() : J(nullptr);
    if (start < args.size()) {
        auto s = args[start];
        if (s == "-")
            std::cin >> body;
        else
            body = J::parse(s);
    }
    if (admin && !body.contains("user"))
        body["user"] = user;
    if (stream)
        body["stream"] = true;
    Client client{url, key, "", timeout, {{"X-MindCluster-User", user}}};
    // A stream that keeps sending runs as long as it needs.
    client.idle = timeout;
    bool failed = false;
    Sink lines = [&](const string &s) {
        auto e = J::parse(s);
        if (e["type"] == "error" || e["type"] == "response.failed")
            failed = true;
        std::cout << e.dump() << std::endl;
    };
    auto r = client.send(method, path, body, stream ? lines : Sink{});
    if (!stream || r.status >= 400)
        std::cout << r.body.dump() << "\n";
    return r.status >= 500 || failed ? 4 : r.status >= 400 ? 3 : 0;
} catch (const Error &e) {
    std::cerr << e.body().dump() << "\n";
    return e.status >= 500 ? 4 : 2;
} catch (const std::exception &e) {
    std::cerr << J{{"error", e.what()}}.dump() << "\n";
    return 2;
}
