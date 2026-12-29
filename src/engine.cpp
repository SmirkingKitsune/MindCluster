#include "mc/engine.hpp"
#include <iostream>
#include <regex>
namespace mc {
namespace {
constexpr int64_t hour = 3600000, day = 24 * hour;
bool exact(const string &version) {
    static const std::regex shape(R"([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(\.post[0-9]{1,6})?)");
    return std::regex_match(version, shape);
}
// A release the package index named, as this machine or a peer read it.
bool plausible(const J &release) {
    static const std::regex date("([0-9]{4}-[0-9]{2}-[0-9]{2})?");
    return release.is_object() && release.value("latest", J()).is_string() &&
           exact(release["latest"]) && release.value("published", J("")).is_string() &&
           std::regex_match(release.value("published", ""), date) &&
           release.value("checked_at", J()).is_number_integer();
}
} // namespace
bool Engine::newer(const string &a, const string &b) {
    auto numbers = [](const string &version) {
        std::vector<int> out;
        static const std::regex number("[0-9]+");
        for (std::sregex_iterator it(version.begin(), version.end(), number), end; it != end; ++it)
            out.push_back(std::stoi(it->str()));
        return out;
    };
    return numbers(a) > numbers(b);
}
Engine::Engine(const Config &cfg, Helper helper)
    // Simulated daemons, which the tests start, leave the package index alone.
    : every(std::max<int64_t>(
          0, cfg.options.value("engine_check_ms", cfg.options.value("fake", false) ? 0 : day))),
      c(cfg), help(std::move(helper)) {
    auto file = c.dir / "engine.json";
    if (fs::exists(file))
        release = J::parse(read_file(file), nullptr, false);
    if (!plausible(release))
        release = J::object();
}
string Engine::version() {
    std::lock_guard l(mu);
    return found.value("version", base);
}
// The newest release this machine could install, when it has an older one. A machine
// without any gets one with its first deployment.
string Engine::update() {
    auto releases = found.value("releases", J::array());
    if (releases.empty())
        return "";
    string best = releases.back();
    // The newest of each engine here: the language one, and the one for images.
    std::map<string, string> have;
    for (auto &one : found.value("installed", J::array())) {
        string version = one.at("version");
        auto &newest = have[one.at("engine")];
        if (newest.empty() || newer(version, newest))
            newest = version;
    }
    for (auto &[engine, version] : have)
        if (newer(best, version))
            return best;
    return "";
}
J Engine::view() {
    auto to = update();
    J out = {{"version", found.value("version", base)},
             {"installed", found.value("installed", J::array())},
             {"releases", found.value("releases", J::array())},
             {"update", to.empty() ? J(nullptr) : J(to)},
             // A published release that needs a newer MindCluster.
             {"unsupported", nullptr},
             {"job", job},
             {"checking", checking}};
    out.update(release);
    string latest = release.value("latest", "");
    if (!latest.empty() && !out["releases"].empty() && newer(latest, out["releases"].back()))
        out["unsupported"] = latest;
    if (!problem.empty())
        out["check_error"] = problem;
    return out;
}
J Engine::status() {
    std::lock_guard l(mu);
    return view();
}
void Engine::sample(const J &report) {
    if (!report.is_object() || !report.contains("version"))
        return;
    std::lock_guard l(mu);
    found = report;
    // A machine without the app says it in its log.
    if (auto to = update(); !to.empty() && to != told) {
        told = to;
        std::cerr << "SGLang " << to << " is available. New deployments here use "
                  << found.value("version", base) << " until it is installed\n";
    }
}
void Engine::look(const J &peers) {
    std::lock_guard l(mu);
    for (auto &[id, peer] : peers.items()) {
        auto theirs = peer.value("engine", J::object());
        if (id == c.id || !peer.value("online", false) || !plausible(theirs) ||
            theirs["checked_at"] <= release.value("checked_at", int64_t(0)) ||
            // A clock that runs ahead would put off the next check.
            theirs["checked_at"] > now() + 60000)
            continue;
        release = {{"latest", theirs["latest"]},
                   {"published", theirs.value("published", "")},
                   {"checked_at", theirs["checked_at"]}};
        save(c.dir / "engine.json", release.dump());
        problem.clear();
    }
    // Peers get a minute to share an answer first. After a failure, wait an hour.
    if (every && !checking && now() - started >= std::min(every, int64_t(60000)) &&
        now() - release.value("checked_at", int64_t(0)) >= every &&
        now() - asked >= std::min(every, hour))
        check();
}
void Engine::check() {
    checking = true;
    asked = now();
    asking = std::jthread([this] {
        J answer;
        string why;
        try {
            answer = help("engine-release", J::object());
            answer["checked_at"] = now();
            require(plausible(answer), "Couldn’t read SGLang’s releases from PyPI");
        } catch (const std::exception &e) {
            why = e.what();
        }
        std::lock_guard l(mu);
        checking = false;
        problem = why;
        if (!why.empty())
            return;
        release = answer;
        try {
            save(c.dir / "engine.json", release.dump());
        } catch (const std::exception &e) {
            std::cerr << "Saving the newest SGLang release failed: " << e.what() << "\n";
        }
    });
}
J Engine::change(const J &request) {
    string action = request.value("action", "");
    require(action == "install" || action == "check", "Expected install or check");
    std::lock_guard l(mu);
    if (action == "check") {
        if (!checking)
            check();
        return view();
    }
    require(!found.empty(), "This machine is still finding out what it has. Try again shortly",
            "busy", 503);
    auto &releases = found["releases"];
    string version = request.value("version", releases.back().get<string>());
    require(exact(version), "Specify an exact SGLang release");
    require(std::find(releases.begin(), releases.end(), version) != releases.end(),
            "This version of MindCluster can’t install SGLang " + version, "unknown_release", 409);
    require(!job.is_object() || job.at("state") != "installing",
            "This machine is already installing SGLang", "busy", 409);
    job = {{"version", version}, {"state", "installing"}, {"started_at", now()}};
    // A finished job has left the lock, so replacing its thread joins at once.
    installing = std::jthread([this, version] {
        J report;
        string why;
        try {
            report = help("engine-update", {{"version", version}});
        } catch (const std::exception &e) {
            why = e.what();
        }
        std::lock_guard l(mu);
        if (why.empty()) {
            found = report;
            job = nullptr;
        } else {
            job["state"] = "failed";
            job["error"] = why;
        }
    });
    return view();
}
void Engine::finish() {
    if (installing.joinable())
        installing.join();
    if (asking.joinable())
        asking.join();
}
} // namespace mc
