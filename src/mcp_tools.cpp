#include "mc/mcp_tools.hpp"
#include <regex>
#include <sstream>

namespace mc {
namespace {
const J identity = {{"name", "MindCluster"}, {"version", MC_VERSION}};
J rpc_result(const WireReply &response, int id) {
    auto envelope = J::parse(response.bytes, nullptr, false);
    if (!envelope.is_discarded())
        return envelope;
    auto type = response.headers.find("content-type");
    if (type == response.headers.end() || !type->second.starts_with("text/event-stream"))
        return nullptr;
    std::istringstream stream(response.bytes + "\n\n");
    string line, event;
    while (std::getline(stream, line)) {
        if (line.ends_with('\r'))
            line.pop_back();
        if (line.starts_with("data:")) {
            event += line.substr(line.starts_with("data: ") ? 6 : 5) + "\n";
        } else if (line.empty() && !event.empty()) {
            envelope = J::parse(event, nullptr, false);
            if (envelope.is_object() && envelope.contains("id") && envelope["id"] == id)
                return envelope;
            event.clear();
        }
    }
    return nullptr;
}
} // namespace

bool mcp_endpoint(const string &url) {
    // Only the operator supplies this address. curl verifies HTTPS and does not follow redirects.
    static const std::regex endpoint(
        R"(^((https://([a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]))|(http://(127\.0\.0\.1|localhost|\[::1\])))(:[0-9]{1,5})?(/[a-zA-Z0-9_.~%/+?&=,:@!-]*)?$)");
    return url.size() <= 1024 && std::regex_match(url, endpoint);
}

McpTools::McpTools(const Config &config, const J &server)
    : client{server.at("url")}, version(server.at("protocol")) {
    require(mcp_endpoint(client.url), "Invalid MCP endpoint");
    auto path = config.dir / "mcp-tokens" / server.at("id").get<string>();
    if (fs::exists(path)) {
        client.token = read_file(path);
        require(client.token.find_first_of("\r\n") == string::npos, "Invalid MCP credential");
    }
    client.timeout = 20000;
    client.headers["Accept"] = "application/json, text/event-stream";
    if (version != "2026-07-28")
        open();
}

// Earlier revisions keep state in a session, opened by this handshake.
void McpTools::open() {
    session.clear();
    auto ready = request("initialize", {{"protocolVersion", version},
                         {"capabilities", J::object()}, {"clientInfo", identity}});
    version = ready.value("protocolVersion", "");
    require(version == "2025-11-25" || version == "2025-06-18" || version == "2025-03-26",
            "MCP protocol version unavailable", "mcp_error", 502);
    request("notifications/initialized", J::object(), true);
}

McpTools::~McpTools() {
    if (session.empty())
        return;
    try {
        client.timeout = 2000;
        client.headers["MCP-Protocol-Version"] = version;
        client.headers["Mcp-Session-Id"] = session;
        client.forward("DELETE", "", "", "");
    } catch (...) {
    }
}

J McpTools::request(const string &method, J params, bool notification, bool reopened) {
    auto http = client;
    J envelope = {{"jsonrpc", "2.0"}, {"method", method}, {"params", params}};
    int id = ++next;
    if (!notification)
        envelope["id"] = id;
    if (method != "initialize")
        http.headers["MCP-Protocol-Version"] = version;
    if (!session.empty())
        http.headers["Mcp-Session-Id"] = session;
    if (version == "2026-07-28") {
        envelope["_meta"] = {{"io.modelcontextprotocol/clientInfo", identity}};
        http.headers["Mcp-Method"] = method;
        if (method == "tools/call")
            http.headers["Mcp-Name"] = params.at("name");
    }
    auto result = http.forward("POST", "", envelope.dump(), "application/json");
    if (result.status == 404 && !session.empty() && method != "initialize" && !reopened) {
        // The server ended the session, so it never received this request. The
        // specification requires a new session before trying again.
        open();
        return request(method, std::move(params), notification, true);
    }
    require(result.status >= 200 && result.status < 300,
            "MCP server returned HTTP " + std::to_string(result.status), "mcp_error", 502);
    if (method == "initialize" && result.headers.contains("mcp-session-id"))
        session = result.headers.at("mcp-session-id");
    if (notification)
        return nullptr;
    auto rpc = rpc_result(result, id);
    require(rpc.is_object() && rpc.value("jsonrpc", "") == "2.0" && rpc.contains("id") &&
                rpc["id"] == id && rpc.contains("result") && rpc["result"].is_object(),
            "MCP server did not return a matching result", "mcp_error", 502);
    return rpc.at("result");
}

J McpTools::list() {
    J tools = J::array(), params = J::object();
    for (int page = 0; page < 8; ++page) {
        auto result = request("tools/list", params);
        require(result.contains("tools") && result["tools"].is_array(),
                "MCP server returned no tool list", "mcp_error", 502);
        for (const auto &tool : result["tools"])
            tools.push_back(tool);
        if (!result.contains("nextCursor") || result["nextCursor"].is_null())
            return tools;
        params["cursor"] = result.at("nextCursor");
    }
    throw Error(502, "mcp_error", "MCP tool list exceeded the page limit");
}
J McpTools::call(const string &tool, const J &arguments) {
    return request("tools/call", {{"name", tool}, {"arguments", arguments}});
}
} // namespace mc
