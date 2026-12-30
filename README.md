# HomeProxy Extended (`homeproxy-extended`)

面向现代 **OpenWrt 25.12** 的 sing-box 图形管理界面，基于 HomeProxy LuCI 前端进行扩展，适配上游 **[sing-box-extended](https://github.com/shtorm-7/sing-box-extended)** 内核。

本仓库由两个协同工作的独立软件包组成：

* **`luci-app-homeproxy-extended`**：HomeProxy Extended LuCI 前端，负责界面、节点与服务端配置管理、配置文件生成及 RPC 适配。
* **`sing-box-extended`**：由上游项目发布的 sing-box 扩展内核。本仓库在构建软件源时下载指定版本的上游 APK，不重新编译或维护内核分支。

> **项目分工与上游声明**：本项目是 HomeProxy LuCI 前端的独立扩展维护分支，主要负责前端功能调整、配置生成、RPC 适配、简体中文界面、构建工作流及 APK 软件源发布。前端代码及原有版权、许可声明遵循本仓库 LICENSE 和源文件声明；内核由 [shtorm-7/sing-box-extended](https://github.com/shtorm-7/sing-box-extended) 独立发布和维护，本仓库不维护独立的 sing-box 内核分支。

## HomeProxy Extended OpenWrt 25.12 APK 软件源

本仓库提供面向 **OpenWrt 25.12** 的第三方 APK 软件源。前端软件包由本仓库的 GitHub Actions 构建；内核软件包从指定版本的上游 Release 下载，经过校验后生成签名索引并发布到 GitHub Pages。

| 项目 | 信息 |
| :--- | :--- |
| 软件源索引（packages.adb） | [打开 APK 软件源索引](https://joshuagpt.github.io/homeproxy/openwrt-25.12/aarch64_cortex-a53/packages.adb) |
| 签名公钥 | [下载 public-key.pem](https://joshuagpt.github.io/homeproxy/openwrt-25.12/public-key.pem) |
| 软件源主页 | [HomeProxy Extended APK Feed](https://joshuagpt.github.io/homeproxy/) |
| 适用版本 | OpenWrt 25.12.x |
| 软件包架构 | 以设备架构及上游 Release 实际提供的 APK 资产为准 |
| 包管理器 | apk |

### 添加软件源（OpenWrt 25.12）

操作方式与 Nikki 等第三方软件源类似：**添加一次签名公钥和软件源地址**，之后即可通过 LuCI「系统 → 软件包」刷新列表、搜索和管理软件包。OpenWrt 25.12 使用 APK 包管理器，以下命令会读取 OpenWrt 固件目标架构，并配置对应的 HomeProxy Extended 软件源。

先通过 SSH 登录路由器，执行：

```sh
# 1. 下载并检查 HomeProxy Extended 软件源签名公钥
mkdir -p /etc/apk/keys
wget -O /tmp/homeproxy-extended-repo.pem \
  https://joshuagpt.github.io/homeproxy/openwrt-25.12/public-key.pem &&
grep -q "BEGIN PUBLIC KEY" /tmp/homeproxy-extended-repo.pem &&
grep -q "END PUBLIC KEY" /tmp/homeproxy-extended-repo.pem &&
cp /tmp/homeproxy-extended-repo.pem /etc/apk/keys/homeproxy-extended-repo.pem

# 2. 读取 OpenWrt 固件的目标架构（用于软件源目录）
ARCH="$(. /etc/openwrt_release; printf '%s' "$DISTRIB_ARCH")"
if [ -z "$ARCH" ]; then
  echo "错误：无法从 /etc/openwrt_release 读取 DISTRIB_ARCH" >&2
  exit 1
fi
echo "当前设备软件源架构：$ARCH"
echo "APK 包管理器架构：$(apk --print-arch)"

# 3. 添加对应架构的 APK 软件源（重复执行不会重复写入）
mkdir -p /etc/apk/repositories.d
HOMEPROXY_REPO="https://joshuagpt.github.io/homeproxy/openwrt-25.12/$ARCH/packages.adb"
touch /etc/apk/repositories.d/homeproxy-extended.list
grep -qxF "$HOMEPROXY_REPO" /etc/apk/repositories.d/homeproxy-extended.list ||
  echo "$HOMEPROXY_REPO" >> /etc/apk/repositories.d/homeproxy-extended.list

# 4. 更新软件包索引
apk update

# 5. 查询 HomeProxy Extended 软件包，确认软件源已生效（此步骤不会安装软件）
apk search -x luci-app-homeproxy-extended
apk search -x sing-box-extended
```

如果 `apk update` 成功，且上述查询能找到对应软件包，就表示软件源已添加成功。之后可在 LuCI「系统 → 软件包」中刷新并搜索 `homeproxy-extended`。

**重要：首次验证时不要直接安装软件包。** 尤其是 `sing-box-extended`：它与设备上已有的普通版 `sing-box` 可能存在冲突或替换关系。请先核对版本、依赖和冲突关系；添加软件源和更新索引本身不会替换现有核心。

安装前可先执行模拟安装，检查 APK 将要安装、升级、替换或卸载的软件包：

```sh
apk add --simulate luci-app-homeproxy-extended
```

确认模拟结果符合预期后，再执行正式安装：

```sh
apk add luci-app-homeproxy-extended
```

安装前端时，APK 会根据前端包声明的依赖关系解析并安装对应架构的 `sing-box-extended`，**不需要手动下载内核 APK**。请保留 OpenWrt 官方软件源，以便解析其他系统依赖。

> **迁移注意事项**：
>
> 1. HomeProxy Extended 与原版 `luci-app-homeproxy` 使用部分相同的 LuCI 页面及配置路径，**不能同时安装**。
> 2. 如果设备已安装原版 `luci-app-homeproxy`，请先备份配置，并检查模拟安装是否会移除或替换原版前端。
> 3. 如果设备已安装普通版 `sing-box`，请特别检查模拟结果，确认内核包之间的冲突、替换或卸载计划。
> 4. 在确认模拟结果之前，不要直接执行正式安装或卸载命令。

如需移除该软件源，可删除对应的软件源列表和公钥，再执行 `apk update`；这不会自动卸载已经安装的软件包：

```sh
rm -f /etc/apk/repositories.d/homeproxy-extended.list
rm -f /etc/apk/keys/homeproxy-extended-repo.pem
apk update
```

### 当前发布的软件包

* **`luci-app-homeproxy-extended`**：HomeProxy Extended LuCI 主程序，负责界面、配置管理及 RPC 适配。
* **`sing-box-extended`**：上游 sing-box-extended 核心，按上游 Release 实际提供的设备架构发布。

前端与内核是 **两个独立 APK**，并非合并安装包。前端通过 APK 依赖声明关联 `sing-box-extended`，由包管理器自动处理依赖解析。

### 使用说明与注意事项

1. 请先确认设备运行 **OpenWrt 25.12.x**，并确认 `/etc/openwrt_release` 中的 `DISTRIB_ARCH` 有对应的软件源索引；其他系统版本或架构请勿直接使用此索引。
2. 按照上方“添加软件源”步骤导入签名公钥并配置软件源，然后更新 APK 索引。
3. 这是由本仓库维护的**第三方软件源**，并非 OpenWrt 官方软件源。安装前请检查软件包版本、依赖关系及其对现有系统组件的影响。
4. **前端与内核分开发布**：安装前端时由 APK 根据依赖关系解析内核包；如果设备已安装其他 sing-box 核心，请先核对包间冲突、替换关系和版本要求，不要直接覆盖现有可用环境。
5. **签名公钥可以公开分发**；用于签名的私钥必须由仓库维护者妥善保管，**不得上传到仓库或公开分享**。

> 软件包以本仓库 GitHub Pages 软件源中最近一次成功发布的签名索引为准；上游内核版本以本仓库工作流固定的 Release 版本为准。

## 一、 项目定位与维护范围

本项目专注于 HomeProxy LuCI 前端的功能扩展，以及与 sing-box-extended 内核之间的适配工作。

* **LuCI 界面与交互**：维护 HomeProxy 管理界面及简体中文翻译。
* **配置管理**：维护节点、出站及服务端配置管理和配置文件生成逻辑。
* **RPC 与内核适配**：维护前端与 sing-box-extended 之间的 RPC/API 交互及运行参数适配。
* **节点延迟测试**：维护节点延迟测试功能及结果展示。
* **兼容性验证**：针对工作流固定的上游内核版本进行配置格式和功能兼容性检查。

具体可用协议和功能取决于当前前端实现及所固定的 sing-box-extended 上游版本。请以本仓库实际发布内容和对应版本的上游说明为准。

## 二、 支持的系统与设备架构

| 项目 | 支持范围 |
| :--- | :--- |
| **系统版本** | OpenWrt 25.12.x |
| 包管理器 | APK（apk-tools 3） |
| 前端软件包 | `luci-app-homeproxy-extended` |
| 内核软件包 | `sing-box-extended` |
| **设备架构** | 以所选上游 Release 实际提供的 OpenWrt APK 资产为准 |
| **软件源索引** | 每种受支持的内核架构对应独立目录及签名索引 |

查看设备的软件源目标架构及 APK 包管理器架构：

```sh
. /etc/openwrt_release
printf '软件源目标架构：%s\\n' "$DISTRIB_ARCH"
apk --print-arch
```

> **注意：** `apk --print-arch` 输出的是 APK 包管理器架构（例如 `aarch64`），不一定等于 OpenWrt 固件目标架构。软件源目录使用固件的 `DISTRIB_ARCH`（例如 `aarch64_cortex-a53`），不能直接用 `apk --print-arch` 拼接软件源 URL。

只有上游 Release 确实提供对应架构的内核 APK 时，本仓库才会为该架构生成软件源索引。**请勿使用其他架构的软件包代替。**

旧版 OpenWrt（使用 opkg/IPK 的版本）暂不属于当前 APK 软件源的支持范围。

## 三、 软件源签名与安全说明

* **索引签名**：每个设备架构目录均包含经过签名的 `packages.adb` 软件包索引。
* **私钥管理**：GitHub Actions 使用仓库 Secret `APK_SIGN_KEY` 中的私钥签名索引。
* **客户端验证**：客户端使用公开发布的 `public-key.pem` 验证软件源索引。
* **上游校验**：工作流会校验上游 sing-box-extended Release 资产的 SHA256 摘要，再将对应 APK 纳入软件源。

> **安全提醒**：签名私钥必须由仓库维护者妥善保管，**不得提交到 Git 仓库、上传到公开文件或分享给他人**。客户端只需要公开公钥。添加第三方软件源意味着信任该软件源的签名发布者，请确认软件源地址和公钥来自本项目的官方仓库及 Pages 页面。

## 四、 构建、发布与上游版本管理

本仓库通过 GitHub Actions 构建 HomeProxy Extended 前端 APK，并从固定版本的 [sing-box-extended 上游 Release](https://github.com/shtorm-7/sing-box-extended/releases) 下载各架构内核 APK。

### 1. 发布工作流

1. 构建 `luci-app-homeproxy-extended` 前端 APK。
2. 下载指定上游 Release 的 OpenWrt 架构 APK。
3. 校验上游 APK 的 SHA256 摘要。
4. 按设备架构组织前端与内核软件包。
5. 生成并签名各架构的 `packages.adb` 索引。
6. 将软件源、公钥及校验文件部署到 GitHub Pages。

### 2. 上游版本管理

上游内核版本由工作流参数固定。更新内核版本前，应完成配置格式兼容性检查、前端适配及构建验证。

**内核本身的开发、编译和版本发布由上游项目负责；本仓库负责前端与内核之间的适配和验证。**

## 五、 仓库首次配置（维护者）

首次配置签名软件源或迁移到新的仓库时，需要完成以下设置：

1. 打开 GitHub 仓库 **Settings → Pages**，将 **Build and deployment → Source** 设置为 **GitHub Actions**。
2. 生成 P-256 ECDSA 私钥，并妥善保存在本地安全位置。
3. 打开 **Settings → Secrets and variables → Actions**，创建 Repository secret：
   * **名称：** `APK_SIGN_KEY`
   * **值：** 完整的私钥 PEM 文件内容。
4. 确认私钥已安全备份。**不要将私钥提交到仓库。**

工作流会从该 Secret 读取签名私钥，生成对应的公开密钥，并将签名索引和公钥部署到 GitHub Pages。首次发布可通过发布 GitHub Release，或在 Actions 中手动运行构建工作流并启用 `publish_feed` 完成。

## 六、 开源许可与版权声明

本项目遵循仓库 LICENSE 文件及各源文件中保留的原始版权和许可声明。

* **HomeProxy Extended 前端及其修改部分**：以本仓库 LICENSE 和源文件版权声明为准。
* **sing-box-extended 内核**：由上游项目独立维护，请参阅 [上游仓库](https://github.com/shtorm-7/sing-box-extended) 中的许可证及版权声明。
