package com.corxlabs.automa

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Plain HTTP (and a Google sign-in over it) is allowed only for hosts on a private network. */
class LooksPrivateTest {
    @Test
    fun privateIpv4AddressesAndNames() {
        for (host in listOf("10.0.0.1", "127.0.0.1", "192.168.1.20", "172.16.0.5", "172.31.255.255", "100.64.1.2", "localhost", "pc.local", "box.lan", "phone.tail1234.ts.net", "svc.internal")) {
            assertTrue(host, ServerConfig.looksPrivate(host))
        }
    }

    @Test
    fun namesThatOnlyStartWithAnAddressArePublic() {
        // Read as 10.0.0.1 and 127.0.0.1 once the names were dropped.
        for (host in listOf("10.0.0.1.attacker.example", "127.0.0.1.sslip.io", "192.168.1.1.nip.io", "1.2.3.4.5", "10.0.0.256", "8.8.8.8", "172.32.0.1", "example.com", "10.0.0")) {
            assertFalse(host, ServerConfig.looksPrivate(host))
        }
    }

    @Test
    fun ipv6LoopbackUniqueLocalAndLinkLocalArePrivate() {
        for (host in listOf("::1", "[::1]", "0:0:0:0:0:0:0:1", "fd12:3456:789a::1", "fc00::5", "[fe80::1%wlan0]", "fe80::abcd")) {
            assertTrue(host, ServerConfig.looksPrivate(host))
        }
        for (host in listOf("2001:db8::1", "2606:4700::1111", "[2a00:1450::200e]", "::ffff:8.8.8.8")) {
            assertFalse(host, ServerConfig.looksPrivate(host))
        }
    }
}
