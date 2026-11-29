-- Load the unpacked extension into a Chromium browser on macOS by driving its own
-- extensions page, the same clicks a person makes: Developer mode on, Load unpacked,
-- choose the folder. Chrome and Brave only install unpacked extensions this way.
--
-- Each step is a separate osascript run, because the page's accessibility tree stays
-- empty or stale for the rest of the run that opened the tab or flipped Developer mode:
--
-- osascript load_unpacked_macos.applescript "Brave Browser" brave /path/to/extension open
-- osascript load_unpacked_macos.applescript "Brave Browser" brave /path/to/extension devmode
-- osascript load_unpacked_macos.applescript "Brave Browser" brave /path/to/extension load
--
-- Needs Accessibility permission for the app running osascript (Terminal), and an
-- unlocked screen. A web button is pressed by focusing it and typing a space: an
-- AXPress is no user gesture, so the folder picker would not open. Variable names avoid
-- System Events terms (control, before, contents), which compile into something else.

on openExtensionsTab(appName, urlScheme)
	do shell script "open -a " & quoted form of appName
	delay 3
	tell application "System Events" to tell process appName
		set frontmost to true
		if (count of windows) = 0 then
			keystroke "n" using command down
			delay 1.5
		end if
		keystroke "t" using command down
		delay 0.8
		keystroke urlScheme & "://extensions/"
		key code 36
		delay 3
	end tell
	return "tab open"
end openExtensionsTab

on pressOnPage(appName, wantRole, wantName)
	tell application "System Events" to tell process appName
		set frontmost to true
		try
			set value of attribute "AXManualAccessibility" to true
		end try
		delay 1
		set els to entire contents of window 1
		set labelY to missing value
		if wantRole is "AXCheckBox" then
			repeat with e in els
				try
					if role of e is "AXStaticText" and value of e is wantName then
						set labelY to item 2 of (position of e as list)
						exit repeat
					end if
				end try
			end repeat
			if labelY is missing value then return false
		end if
		repeat with e in els
			try
				set hit to false
				if wantRole is "AXButton" then
					set hit to (role of e is "AXButton" and name of e is wantName)
				else if role of e is "AXCheckBox" then
					set y to item 2 of (position of e as list)
					set hit to ((y - labelY) < 20 and (labelY - y) < 20)
				end if
				if hit then
					set focused of e to true
					delay 0.3
					keystroke space
					return true
				end if
			end try
		end repeat
	end tell
	return false
end pressOnPage

on hasButton(appName, wantName)
	tell application "System Events" to tell process appName
		try
			set value of attribute "AXManualAccessibility" to true
		end try
		delay 1
		repeat with e in (entire contents of window 1)
			try
				if role of e is "AXButton" and name of e is wantName then return true
			end try
		end repeat
	end tell
	return false
end hasButton

on loadFolder(appName, extPath)
	tell application "System Events" to tell process appName
		set nWindows to count of windows
	end tell
	if not my pressOnPage(appName, "AXButton", "Load unpacked") then error "Load unpacked button not found"
	delay 2.5
	tell application "System Events" to tell process appName
		set nSheets to 0
		try
			set nSheets to count of sheets of window 1
		end try
		if nSheets = 0 and (count of windows) = nWindows then error "folder picker did not open"
		keystroke "g" using {command down, shift down}
		delay 1.2
		keystroke extPath
		delay 0.6
		key code 36
		delay 1.5
		key code 36
		delay 3
		keystroke "w" using command down
		try
			set value of attribute "AXManualAccessibility" to false
		end try
	end tell
	return "loaded"
end loadFolder

on run argv
	set appName to item 1 of argv
	set urlScheme to item 2 of argv
	set extPath to item 3 of argv
	set stepName to item 4 of argv
	if stepName is "open" then return my openExtensionsTab(appName, urlScheme)
	if stepName is "devmode" then
		if my hasButton(appName, "Load unpacked") then return "developer mode on"
		if not my pressOnPage(appName, "AXCheckBox", "Developer mode") then error "Developer mode switch not found"
		return "developer mode toggled"
	end if
	if stepName is "load" then return my loadFolder(appName, extPath)
	error "unknown step " & stepName
end run
